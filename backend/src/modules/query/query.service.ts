import { BadRequestException, Injectable, Logger, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { AI_TIMEOUT, AI_TIMEOUT_MESSAGE, aiServiceUrl, isTimeoutError } from "../../common/ai/ai-service";

/** How many earlier messages are sent to the AI service as conversation history. */
const HISTORY_LIMIT = 12;
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { QuerySessionEntity } from "./entities/query-session.entity";
import { QueryMessageEntity, QueryMessageRole } from "./entities/query-message.entity";
import { sanitizeChatContext } from "./chat-context";

@Injectable()
export class QueryService {
  private readonly logger = new Logger(QueryService.name);

  constructor(
    @InjectRepository(QuerySessionEntity)
    private readonly sessionRepository: Repository<QuerySessionEntity>,
    @InjectRepository(QueryMessageEntity)
    private readonly messageRepository: Repository<QueryMessageEntity>
  ) {}

  async createSession(userId: string, title?: string) {
    // This function creates a new query chat session for the current user.
    if (!userId) {
      throw new UnauthorizedException("Missing authenticated user context — cannot create a chat session.");
    }
    const session = this.sessionRepository.create({
      userId,
      title: title || "New Chat",
      lastMessageAt: new Date()
    });
    return this.sessionRepository.save(session);
  }

  async listSessions(userId: string) {
    // This function lists all sessions for the user ordered by latest activity.
    if (!userId) {
      throw new UnauthorizedException("Missing authenticated user context.");
    }
    return this.sessionRepository.find({ where: { userId }, order: { lastMessageAt: "DESC" } });
  }

  async getSession(sessionId: string, userId: string) {
    // This function returns one session and all its messages.
    if (!userId) {
      throw new UnauthorizedException("Missing authenticated user context.");
    }
    const session = await this.sessionRepository.findOne({ where: { id: sessionId, userId } });
    if (!session) {
      throw new NotFoundException("Session not found");
    }
    const messages = await this.messageRepository.find({
      where: { sessionId },
      order: { createdAt: "ASC" }
    });
    return { ...session, messages };
  }

  async deleteSession(sessionId: string, userId: string) {
    // This function deletes a session owned by the current user.
    if (!userId) {
      throw new UnauthorizedException("Missing authenticated user context.");
    }
    const session = await this.sessionRepository.findOne({ where: { id: sessionId, userId } });
    if (!session) {
      throw new NotFoundException("Session not found");
    }
    await this.sessionRepository.delete(session.id);
    return { success: true };
  }

  async sendMessage(
    sessionId: string,
    userId: string,
    content: string,
    documentId?: string,
    context?: Record<string, unknown>,
    role?: string
  ) {
    // This function stores user message, calls AI answer API, and stores assistant response.
    if (!userId) {
      throw new UnauthorizedException("Missing authenticated user context — cannot send a message.");
    }
    context = sanitizeChatContext(context);
    const session = await this.sessionRepository.findOne({ where: { id: sessionId, userId } });
    if (!session) {
      throw new NotFoundException("Session not found");
    }
    // Every conversation is about one chosen warranty; there is no open "search everything" chat.
    if (!documentId) {
      throw new BadRequestException(
        "Choose a warranty first: open a document and use its chat, or create a defect for your truck."
      );
    }
    const [doc] = await this.messageRepository.manager.query(
      `SELECT current_repository, uploaded_by, warranty_kind FROM documents WHERE id = $1`, [documentId]
    );
    // Drivers may pin chat only to a document they uploaded themselves.
    if (!doc) {
      throw new NotFoundException("Document not found");
    }
    if (role !== "admin" && role !== "reviewer" && doc.uploaded_by !== userId) {
      throw new NotFoundException("Document not found");
    }
    // Extended warranties are private to their owner, also from staff.
    if (doc.warranty_kind === "extended" && doc.uploaded_by !== userId) {
      throw new NotFoundException("Document not found");
    }
    if (doc.current_repository === "archived") {
      throw new BadRequestException("This warranty has been removed by the review team, so it can't be searched.");
    }
    if (doc.current_repository === "rejected") {
      throw new BadRequestException("Our team rejected this warranty, so it can't be searched.");
    }
    const previousUserMessageCount = await this.messageRepository.count({
      where: { sessionId, role: QueryMessageRole.USER }
    });

    // The LATEST earlier turns (newest first, then put back in order), read
    // BEFORE saving the new message: the new message goes to the AI service
    // as `question`, so it must not also appear in the history.
    const history = (
      await this.messageRepository.find({
        where: { sessionId },
        order: { createdAt: "DESC" },
        take: HISTORY_LIMIT
      })
    ).reverse();

    const userMessage = this.messageRepository.create({
      sessionId,
      role: QueryMessageRole.USER,
      content
    });
    await this.messageRepository.save(userMessage);

    const aiUrl = aiServiceUrl("/query/answer");
    this.logger.log(`sendMessage -> AI ${aiUrl} sessionId=${sessionId}`);

    let httpResponse: Response | undefined;
    let timedOut = false;
    let rawText = "";
    try {
      httpResponse = await fetch(aiUrl, {
        signal: AbortSignal.timeout(AI_TIMEOUT.ANSWER),
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question: content,
          conversationHistory: history.map((item) => ({ role: item.role, content: item.content })),
          documentId: documentId || undefined,
          // sessionId lets the ai-service tag this turn's cost_events rows.
          sessionId,
          userId,
          context: context || undefined
        })
      });
      rawText = await httpResponse.text();
    } catch (err: any) {
      if (isTimeoutError(err)) {
        timedOut = true;
        httpResponse = undefined;
        this.logger.error(`AI service timed out after ${AI_TIMEOUT.ANSWER}ms url=${aiUrl}`);
      } else {
        httpResponse = undefined;
        this.logger.error(`AI service unreachable url=${aiUrl} error=${err?.message ?? err}`);
      }
    }

    let aiResponse: any = {};
    let status = 0;
    if (httpResponse) {
      status = httpResponse.status;
      if (httpResponse.ok) {
        try {
          aiResponse = JSON.parse(rawText);
        } catch (err: any) {
          this.logger.error(
            `AI returned 200 but body was not JSON. body=${rawText.slice(0, 200)} err=${err?.message ?? err}`
          );
        }
      } else {
        this.logger.error(
          `AI service answer failed status=${status} body=${rawText.slice(0, 500)}`
        );
      }
    }
    this.logger.log(
      `AI answer status=${status} reachable=${Boolean(httpResponse)} answerChars=${(aiResponse?.answer ?? "").length} evidence=${(aiResponse?.evidence ?? []).length}`
    );

    let assistantContent: string;
    if (aiResponse.answer) {
      assistantContent = aiResponse.answer;
    } else if (timedOut) {
      assistantContent = AI_TIMEOUT_MESSAGE;
    } else if (!httpResponse) {
      assistantContent = "Could not reach the AI service. Please try again in a moment.";
    } else if (!httpResponse.ok) {
      assistantContent = `AI service error (status ${status}). Please try again.`;
    } else {
      assistantContent = "I could not find enough certified evidence to answer this.";
    }

    const assistantMessage = this.messageRepository.create({
      sessionId,
      role: QueryMessageRole.ASSISTANT,
      content: assistantContent,
      confidenceScore: aiResponse.confidence || 0,
      evidenceJson: {
        evidence: aiResponse.evidence || [],
        responseType: aiResponse.responseType,
        decision: aiResponse.decision,
        coverageDecision: aiResponse.coverageDecision,
        explanation: aiResponse.explanation,
        matchedComponent: aiResponse.matchedComponent,
        durationMonths: aiResponse.durationMonths,
        mileageLimit: aiResponse.mileageLimit,
        mileageUnit: aiResponse.mileageUnit,
        checks: aiResponse.checks,
        exclusions: aiResponse.exclusions,
        conditions: aiResponse.conditions,
        limitOfLiability: aiResponse.limitOfLiability,
        deductible: aiResponse.deductible,
        planTier: aiResponse.planTier,
        candidates: aiResponse.candidates,
        fields: aiResponse.fields,
        coverages: aiResponse.coverages,
        turnCostUsd: aiResponse.turnCostUsd
      },
      metadataFiltersAppliedJson: {
        ...(aiResponse.filters || {}),
        context: aiResponse.context || context || {},
        cost: aiResponse.cost || undefined
      }
    });
    await this.messageRepository.save(assistantMessage);

    if (
      previousUserMessageCount === 0 &&
      (session.title === "New Chat" || session.title === "New Warranty Session")
    ) {
      const title = content
        .replace(/\s+/g, " ")
        .trim()
        .split(" ")
        .slice(0, 7)
        .join(" ");
      session.title = title.length > 0 ? title : "New Chat";
    }
    session.lastMessageAt = new Date();
    await this.sessionRepository.save(session);

    return assistantMessage;
  }
}
