import {
  BadRequestException,
  GatewayTimeoutException,
  Injectable,
  Logger,
  NotFoundException
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { DefectEntity } from "./entities/defect.entity";
import { DefectMessageEntity, DefectMessageRole } from "./entities/defect-message.entity";
import { DocumentEntity } from "../documents/entities/document.entity";
import { DocumentRepository, ProcessingStatus } from "../documents/entities/document-status.enum";
import { CreateDefectDto } from "./dto/create-defect.dto";
import { AI_TIMEOUT, AI_TIMEOUT_MESSAGE, aiFetch, isTimeoutError } from "../../common/ai/ai-service";
import { normalizeMake, normalizeModel } from "../../common/vehicle-key";
import { UserRole } from "../../common/enums/user-role.enum";
import { v4 as uuidv4 } from "uuid";

/** Who is asking. Drivers (role "user") get vehicle-level data only. */
export type DefectViewer = { userId?: string; role?: string };
const isStaff = (v?: DefectViewer) => v?.role === UserRole.ADMIN || v?.role === UserRole.REVIEWER;

/** How many earlier messages are sent to the AI service as conversation history. */
const HISTORY_LIMIT = 12;

export type AvailabilityStatus = "available" | "processing" | "pending_review" | "not_found";

const AVAILABILITY_MESSAGES: Record<AvailabilityStatus, string> = {
  available: "We have a warranty for this vehicle. You can create a defect now.",
  processing:
    "Your warranty has been approved and is still being processed. Try again in a few minutes.",
  pending_review:
    "A warranty for this vehicle has been uploaded and is waiting for our team to review it. You can create a defect once it is approved.",
  not_found:
    "We don't have a warranty for this vehicle yet. Upload your warranty document and our team will review it."
};

@Injectable()
export class DefectsService {
  private readonly logger = new Logger(DefectsService.name);

  constructor(
    @InjectRepository(DefectEntity)
    private readonly defectsRepo: Repository<DefectEntity>,
    @InjectRepository(DefectMessageEntity)
    private readonly messagesRepo: Repository<DefectMessageEntity>,
    @InjectRepository(DocumentEntity)
    private readonly documentsRepo: Repository<DocumentEntity>
  ) {}

  /** Same normalizer as the duplicate rule (common/vehicle-key.ts). */
  private normalizeMakeForGrouping(make?: string | null): string {
    return normalizeMake(make);
  }
  private normalizeModelForGrouping(model?: string | null): string {
    return normalizeModel(model);
  }

  /** One entry per UNIQUE Make+Model+Year, each carrying the list of specific
   *  vehicles (documents/VINs) behind it. The dropdown shows the group once;
   *  a second selector only appears client-side when vehicles.length > 1.
   *  Only certified AND fully processed warranties are listed, and only light
   *  columns are read (the VIN/chassis is pulled out of the JSON in SQL). */
  async listEligibleDocuments(viewer?: DefectViewer) {
    const staff = isStaff(viewer);
    const rows: Array<Record<string, any>> = await this.documentsRepo.query(
      `SELECT id, original_filename, make, model, year, warranty_type,
              COALESCE(
                NULLIF(metadata_json->>'vin', ''),
                NULLIF(master_schema_json->'vehicle'->'vin'->>'value', ''),
                NULLIF(metadata_json->>'chassis_id', ''),
                NULLIF(master_schema_json->'vehicle'->'chassis_id'->>'value', '')
              ) AS identifier
         FROM documents
        WHERE current_repository = $1
          AND processing_status = $2
          AND COALESCE(make, '') <> ''
          AND COALESCE(model, '') <> ''
        ORDER BY uploaded_at DESC`,
      [DocumentRepository.CERTIFIED, ProcessingStatus.PROCESSING_COMPLETE]
    );

    const groups = new Map<
      string,
      {
        make: string;
        model: string;
        year: number | null;
        vehicles: Array<{
          documentId: string;
          warrantyType: string;
          originalFilename?: string;
          vinSuffix?: string | null;
        }>;
      }
    >();

    for (const d of rows) {
      const year = d.year === null || d.year === undefined ? null : Number(d.year);
      const key = `${this.normalizeMakeForGrouping(d.make)}|${this.normalizeModelForGrouping(d.model)}|${
        year ?? ""
      }`;
      if (!groups.has(key)) {
        groups.set(key, { make: d.make, model: d.model, year, vehicles: [] });
      }
      // Drivers get the vehicle and the id needed to file a defect, never the
      // uploader's file name or a VIN / chassis fragment.
      groups.get(key)!.vehicles.push(
        staff
          ? {
              documentId: d.id,
              originalFilename: d.original_filename,
              warrantyType: d.warranty_type || "standard",
              vinSuffix: d.identifier ? String(d.identifier).slice(-6) : null
            }
          : { documentId: d.id, warrantyType: d.warranty_type || "standard" }
      );
    }

    return Array.from(groups.values());
  }

  /**
   * Tells a driver whether a warranty for their vehicle exists and is usable.
   * Precedence: available (certified + processing_complete) > processing
   * (certified, not yet complete) > pending_review > not_found.
   */
  async checkAvailability(make?: string, model?: string, year?: number, viewer?: DefectViewer) {
    const userId = viewer?.userId;
    if (/[\u0000-\u001f\u007f]/.test(`${make ?? ""}${model ?? ""}`)) {
      throw new BadRequestException("Make and model must be plain text.");
    }
    if ((make ?? "").length > 100 || (model ?? "").length > 100) {
      throw new BadRequestException("Make and model must be at most 100 characters.");
    }
    const myMake = this.normalizeMakeForGrouping(make);
    const myModel = this.normalizeModelForGrouping(model);
    if (!myMake) {
      throw new BadRequestException("Please provide the vehicle make.");
    }

    // Narrow in SQL by the first word of the make (normalized text has no LIKE
    // wildcards), then compare exactly with the shared normalizer.
    const firstWord = myMake.split(" ")[0];
    const rows: Array<Record<string, any>> = await this.documentsRepo.query(
      `SELECT id, original_filename, make, model, year, warranty_type, uploaded_by,
              current_repository, processing_status
         FROM documents
        WHERE current_repository IN ($1, $2)
          AND LOWER(make) LIKE $3
        ORDER BY uploaded_at DESC`,
      [DocumentRepository.CERTIFIED, DocumentRepository.PENDING_REVIEW, `%${firstWord}%`]
    );

    const modelMatches = (docModel: string | null) => {
      if (!myModel) return true;
      const other = this.normalizeModelForGrouping(docModel);
      return !!other && (other.includes(myModel) || myModel.includes(other));
    };
    const toYear = (v: unknown) => (v === null || v === undefined ? null : Number(v));

    type Match = {
      documentId: string;
      filename: string;
      make: string | null;
      model: string | null;
      year: number | null;
      warrantyType: string | null;
      uploadedBy: string;
      repository: string;
      processingStatus: string;
    };
    const matches: Match[] = rows
      .filter((r) => this.normalizeMakeForGrouping(r.make) === myMake && modelMatches(r.model))
      .map((r) => ({
        documentId: r.id as string,
        filename: r.original_filename as string,
        make: r.make as string | null,
        model: r.model as string | null,
        year: toYear(r.year),
        warrantyType: (r.warranty_type as string | null) ?? null,
        uploadedBy: r.uploaded_by as string,
        repository: r.current_repository as string,
        processingStatus: r.processing_status as string
      }));

    const yearOk = (y: number | null) => year === undefined || y === year;
    const certified = matches.filter((m) => m.repository === DocumentRepository.CERTIFIED && yearOk(m.year));
    const available = certified.filter((m) => m.processingStatus === ProcessingStatus.PROCESSING_COMPLETE);
    // Act 2 failed: certified but never indexed. Not "processing" forever.
    const failed = certified.filter((m) => m.processingStatus === ProcessingStatus.FAILED);
    const processing = certified.filter(
      (m) => m.processingStatus !== ProcessingStatus.PROCESSING_COMPLETE && m.processingStatus !== ProcessingStatus.FAILED
    );
    // A pending upload often has no year extracted yet, so a missing year still counts.
    const pending = matches.filter(
      (m) => m.repository === DocumentRepository.PENDING_REVIEW && (m.year === null || yearOk(m.year))
    );

    let status: AvailabilityStatus;
    let docs: Match[];
    let message: string | undefined;
    if (available.length > 0) {
      status = "available";
      docs = available;
    } else if (processing.length > 0) {
      status = "processing";
      docs = processing;
    } else if (pending.length > 0) {
      status = "pending_review";
      docs = pending;
    } else if (failed.length > 0) {
      status = "processing";
      docs = failed;
      message =
        "Your warranty was approved but could not be processed. Our team has been alerted; please contact support if this does not resolve soon.";
    } else {
      status = "not_found";
      docs = [];
      // The driver's own upload may still be being read (make not extracted yet),
      // so it cannot match by make. Do not tell them to upload it again.
      if (userId) {
        const unread: Array<Record<string, any>> = await this.documentsRepo.query(
          `SELECT id, original_filename FROM documents
            WHERE uploaded_by = $1 AND current_repository = $2 AND make IS NULL
              AND processing_status::text <> 'failed'
              AND uploaded_at > NOW() - INTERVAL '30 days'
            ORDER BY uploaded_at DESC LIMIT 5`,
          [userId, DocumentRepository.PENDING_REVIEW]
        );
        if (unread.length > 0) {
          status = "pending_review";
          message =
            "Your recent upload is still being read or waiting for review, so we can't match it to a vehicle yet. You don't need to upload it again.";
          docs = unread.map((r) => ({
            documentId: r.id, filename: r.original_filename, make: null, model: null, year: null,
            warrantyType: null, uploadedBy: userId,
            repository: DocumentRepository.PENDING_REVIEW, processingStatus: ""
          }));
        }
      }
    }

    this.recordAvailabilityCheck(make, model, year, myMake, myModel, status, userId);

    const staff = isStaff(viewer);
    return {
      status,
      message: message ?? AVAILABILITY_MESSAGES[status],
      documents: docs.map((d) => {
        if (staff) {
          return { documentId: d.documentId, filename: d.filename, make: d.make, model: d.model, year: d.year };
        }
        const own = !!userId && d.uploadedBy === userId;
        const vehicle = { make: d.make, model: d.model, year: d.year, warrantyType: d.warrantyType };
        if (d.repository === DocumentRepository.CERTIFIED) {
          // The id is what the defect form needs; nothing else about the upload.
          return { documentId: d.documentId, ...vehicle, ...(own ? { filename: d.filename } : {}) };
        }
        // Pending: the driver's own upload keeps its id; someone else's is a status only.
        return own
          ? { documentId: d.documentId, filename: d.filename, ...vehicle, status: "waiting for review" }
          : { ...vehicle, status: "waiting for review" };
      })
    };
  }

  /** Logs the lookup for the analytics "demand gaps" list. Fire-and-forget:
   *  a logging failure must never break the driver's request. */
  private recordAvailabilityCheck(
    make: string | undefined,
    model: string | undefined,
    year: number | undefined,
    makeKey: string,
    modelKey: string,
    status: AvailabilityStatus,
    userId?: string
  ) {
    const clip = (v: string | undefined) => (v ? v.trim().slice(0, 255) : null);
    this.documentsRepo
      .query(
        `INSERT INTO availability_checks (make, model, year, make_key, model_key, status, user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [clip(make), clip(model), year ?? null, makeKey.slice(0, 255), modelKey.slice(0, 255), status, userId ?? null]
      )
      .catch((err) => this.logger.warn(`availability_checks insert failed: ${err?.message ?? err}`));
  }

  private async callAi(
    question: string,
    documentId: string,
    context: Record<string, unknown>,
    conversationHistory: Array<{ role: string; content: string }>,
    ids: { defectId: string; userId?: string }
  ): Promise<any> {
    let httpResponse: Response;
    let text: string;
    try {
      httpResponse = await aiFetch(
        "/defect/answer",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // defectId / userId let the ai-service tag cost_events (migration 013).
          body: JSON.stringify({
            question,
            documentId,
            context,
            conversationHistory,
            defectId: ids.defectId,
            userId: ids.userId
          })
        },
        AI_TIMEOUT.ANSWER
      );
      text = await httpResponse.text();
    } catch (err: any) {
      if (err instanceof GatewayTimeoutException || isTimeoutError(err)) {
        this.logger.error(`AI defect service timed out after ${AI_TIMEOUT.ANSWER}ms`);
        throw new GatewayTimeoutException(AI_TIMEOUT_MESSAGE);
      }
      this.logger.error(`AI defect service unreachable: ${err?.message ?? err}`);
      throw new BadRequestException("Could not reach the AI service. Please try again.");
    }
    if (!httpResponse.ok) {
      this.logger.error(`AI defect service error status=${httpResponse.status} body=${text.slice(0, 300)}`);
      throw new BadRequestException(`AI service error (status ${httpResponse.status}).`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new BadRequestException("AI service returned an unreadable response.");
    }
  }

  /** Creates the defect AND immediately produces the first verdict — no second round-trip needed. */
  async create(createDto: CreateDefectDto, userId: string) {
    const document = await this.documentsRepo.findOne({
      where: { id: createDto.documentId },
      select: ["id", "make", "model", "year", "warrantyType", "currentRepository", "processingStatus"]
    });
    if (!document) {
      throw new NotFoundException("Document not found");
    }
    if (document.currentRepository !== DocumentRepository.CERTIFIED) {
      throw new BadRequestException("Document must be certified before reporting a defect against it");
    }
    if (document.processingStatus === ProcessingStatus.FAILED) {
      throw new BadRequestException(
        "This warranty was approved but could not be processed, so it can't be used for defects yet. Please contact support."
      );
    }
    if (document.processingStatus !== ProcessingStatus.PROCESSING_COMPLETE) {
      throw new BadRequestException("This warranty is still being processed. Try again in a few minutes.");
    }

    const context = {
      eligibility: {
        purchase_date: createDto.purchaseDate,
        current_mileage: createDto.currentMileage
      }
    };

    // The id is chosen before the AI call so its cost can be tagged with it.
    const defectId = uuidv4();
    const aiResponse = await this.callAi(createDto.reportedDefect, createDto.documentId, context, [], {
      defectId,
      userId
    });

    const defect = this.defectsRepo.create({
      id: defectId,
      documentId: createDto.documentId,
      reportedDefect: createDto.reportedDefect,
      purchaseDate: createDto.purchaseDate,
      currentMileage: createDto.currentMileage,
      createdBy: userId,
      make: document.make,
      model: document.model,
      year: document.year,
      warrantyType: document.warrantyType,
      primaryDecision: aiResponse.primary_decision || aiResponse.coverageDecision,
      primaryComponent: aiResponse.clause_results?.[0]?.warranty_heading,
      primaryCoverageId: aiResponse.clause_results?.[0]?.coverage_id,
      overallConfidenceScore: aiResponse.overall_confidence_score ?? aiResponse.confidence,
      contextJson: aiResponse.context || context
    });
    const saved = await this.defectsRepo.save(defect);

    const userMessage = await this.messagesRepo.save(
      this.messagesRepo.create({
        defectId: saved.id,
        role: DefectMessageRole.USER,
        content: createDto.reportedDefect
      })
    );
    const assistantMessage = await this.messagesRepo.save(
      this.messagesRepo.create({
        defectId: saved.id,
        role: DefectMessageRole.ASSISTANT,
        content: aiResponse.user_message || aiResponse.answer || "No answer generated.",
        evidenceJson: aiResponse,
        confidenceScore: aiResponse.overall_confidence_score ?? aiResponse.confidence
      })
    );

    return { ...saved, messages: [userMessage, assistantMessage] };
  }

  /** Scoped to the caller — no longer leaks every user's defects. */
  async findAll(userId: string): Promise<DefectEntity[]> {
    return this.defectsRepo.find({
      where: { createdBy: userId },
      order: { createdAt: "DESC" }
    });
  }

  /** Now actually returns the conversation, not a bare row. */
  async findOne(id: string, userId: string) {
    const defect = await this.defectsRepo.findOne({ where: { id, createdBy: userId } });
    if (!defect) {
      throw new NotFoundException(`Defect with id ${id} not found`);
    }
    const messages = await this.messagesRepo.find({
      where: { defectId: id },
      order: { createdAt: "ASC" }
    });
    return { ...defect, messages };
  }

  async addMessage(defectId: string, content: string, userId: string) {
    const defect = await this.defectsRepo.findOne({ where: { id: defectId, createdBy: userId } });
    if (!defect) {
      throw new NotFoundException(`Defect with id ${defectId} not found`);
    }
    const [doc] = await this.documentsRepo.query(
      `SELECT current_repository FROM documents WHERE id = $1`, [defect.documentId]
    );
    if (doc && doc.current_repository !== DocumentRepository.CERTIFIED) {
      throw new BadRequestException(
        "The warranty for this defect has been removed by the review team, so it can't be checked further. Your earlier answers are still shown."
      );
    }

    // History = the latest earlier turns, read BEFORE saving the new message:
    // the new message is sent separately as `question`, so it must not also
    // appear in the history.
    const priorMessages = (
      await this.messagesRepo.find({
        where: { defectId },
        order: { createdAt: "DESC" },
        take: HISTORY_LIMIT
      })
    ).reverse();

    await this.messagesRepo.save(
      this.messagesRepo.create({ defectId, role: DefectMessageRole.USER, content })
    );

    const conversationHistory = priorMessages.map((m) => ({
      role: String(m.role).toLowerCase(),
      content: m.content
    }));

    const aiResponse = await this.callAi(content, defect.documentId, defect.contextJson || {}, conversationHistory, {
      defectId: defect.id,
      userId
    });

    const assistantMessage = await this.messagesRepo.save(
      this.messagesRepo.create({
        defectId,
        role: DefectMessageRole.ASSISTANT,
        content: aiResponse.user_message || aiResponse.answer || "No answer generated.",
        evidenceJson: aiResponse,
        confidenceScore: aiResponse.overall_confidence_score ?? aiResponse.confidence
      })
    );

    defect.contextJson = aiResponse.context || defect.contextJson;
    if (aiResponse.primary_decision) defect.primaryDecision = aiResponse.primary_decision;
    if (aiResponse.clause_results?.[0]) {
      defect.primaryComponent = aiResponse.clause_results[0].warranty_heading;
      defect.primaryCoverageId = aiResponse.clause_results[0].coverage_id;
    }
    await this.defectsRepo.save(defect);

    return assistantMessage;
  }

  async transcribeVoiceToEnglish(file: Express.Multer.File): Promise<{ text: string }> {
    // Sent as base64 inside a JSON body — same proven request pattern as
    // callAi() above — NOT multipart/form-data. Node's native fetch() +
    // FormData + Blob(buffer) for outgoing requests is unreliable in this
    // Node version and was failing before the request ever left this
    // process (zero incoming logs on the ai-service side proved this).
    let res: Response;
    try {
      res = await aiFetch(
        "/voice/translate",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            audioBase64: file.buffer.toString("base64"),
            filename: file.originalname || "audio.webm",
            mimeType: file.mimetype || "audio/webm"
          })
        },
        AI_TIMEOUT.DEFAULT
      );
    } catch (err: any) {
      if (err instanceof GatewayTimeoutException) throw err;
      this.logger.error(`voice translate unreachable: ${err?.message ?? err}`);
      throw new BadRequestException("Could not reach the voice transcription service.");
    }
    if (!res.ok) {
      throw new BadRequestException(`Voice transcription failed (status ${res.status}).`);
    }
    try {
      return await res.json();
    } catch (err: any) {
      if (isTimeoutError(err)) throw new GatewayTimeoutException(AI_TIMEOUT_MESSAGE);
      throw new BadRequestException("Voice transcription returned an unreadable response.");
    }
  }
}
