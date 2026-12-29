import { coversYear, yearLabel } from "../../common/model-years";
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
import { LIVE_REPOSITORIES } from "../../common/warranty-kind";
import { VehiclesService } from "../vehicles/vehicles.service";
import { VehicleEntity } from "../vehicles/entities/vehicle.entity";

/** Best answer wins when a vehicle's Extended and Regular warranties are both checked. */
const DECISION_RANK: Record<string, number> = { COVERED: 3, POSSIBLY_COVERED: 2, NOT_COVERED: 0 };
const rankOf = (d?: string | null) => (d && d in DECISION_RANK ? DECISION_RANK[d] : 1);

/**
 * One sentence telling the driver which of the vehicle's warranties were not checked, so a
 * "not covered" from the maker's warranty is not mistaken for the final word. Null if none.
 */
function skippedNoteFor(skipped: Array<{ warrantyKind: string; reason: string }>): string | null {
  if (!skipped.length) return null;
  const reading = skipped.filter((s) => s.reason === "still_being_read");
  const unreadable = skipped.filter((s) => s.reason === "could_not_be_read");
  const otherVin = skipped.filter((s) => s.reason === "other_vin");
  const name = (list: typeof skipped) =>
    list.some((s) => s.warrantyKind === "extended") && list.some((s) => s.warrantyKind === "regular")
      ? "Some of your warranties"
      : list[0].warrantyKind === "extended"
        ? list.length > 1 ? "Your Extended warranties" : "Your Extended warranty"
        : "The maker's warranty";
  const parts: string[] = [];
  if (reading.length) parts.push(`${name(reading)} ${reading.length > 1 || name(reading).startsWith("Some") ? "are" : "is"} still being read, so we did not check ${reading.length > 1 ? "them" : "it"} yet. Check again in a few minutes.`);
  if (otherVin.length) parts.push(`${otherVin.length > 1 ? "Some of your Extended plans are" : "One of your Extended plans is"} written for a different VIN than this truck's, so we did not use ${otherVin.length > 1 ? "them" : "it"}. Check that you uploaded the right plan.`);
  if (unreadable.length) parts.push(`${name(unreadable)} could not be read, so ${unreadable.length > 1 ? "they were" : "it was"} not checked. Please upload a clear copy or contact support.`);
  return parts.join(" ");
}

/** The deciding clause of one AI answer, trimmed to what a result screen shows. */
function topClause(answer: any) {
  const c = Array.isArray(answer?.clause_results) ? answer.clause_results[0] : null;
  if (!c) return null;
  const elig = c.asset_eligibility || {};
  return {
    heading: c.warranty_heading ?? null,
    decision: c.decision ?? null,
    quote: c.quote ?? null,
    page: c.page_number ?? null,
    explanation: c.explanation ?? null,
    coverageEndsOn: elig.warranty_expiration_date ?? null,
    mileageLimit: elig.warranty_mileage_limit ?? null
  };
}

/** Who is asking. Drivers (role "user") get vehicle-level data only. */
export type DefectViewer = { userId?: string; role?: string };
const isStaff = (v?: DefectViewer) => v?.role === UserRole.ADMIN || v?.role === UserRole.REVIEWER;

/** How many earlier messages are sent to the AI service as conversation history. */
const HISTORY_LIMIT = 12;

export type AvailabilityStatus = "available" | "processing" | "pending_review" | "not_found";

// Same wording as the vehicle page (REGULAR_MESSAGES in vehicles.service.ts): a driver's own
// upload is usable right away, review never blocks them.
const AVAILABILITY_MESSAGES: Record<AvailabilityStatus, string> = {
  available: "We have a warranty for this vehicle. You can create a defect now.",
  processing: "The warranty for this vehicle is still being read. Try again in a few minutes.",
  pending_review:
    "A warranty for this vehicle was uploaded and is waiting for our team's review. Upload your own copy to use it right away.",
  not_found: "We don't have the maker's warranty for this vehicle yet. Upload it and you can use it right away."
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
    private readonly documentsRepo: Repository<DocumentEntity>,
    private readonly vehiclesService: VehiclesService
  ) {}

  /**
   * May this person check a defect against this document? Staff: any live document.
   * Drivers: a shared library warranty (certified Regular), or their OWN live upload,
   * reviewed or not. Someone else's Extended or unreviewed warranty: 404.
   */
  private async loadUsableDocument(documentId: string, viewer?: DefectViewer): Promise<DocumentEntity> {
    const document = await this.documentsRepo.findOne({
      where: { id: documentId },
      select: ["id", "make", "model", "year", "yearTo", "warrantyType", "warrantyKind", "currentRepository", "processingStatus",
               "uploadedBy", "ownerPurchaseDate", "originalFilename"]
    });
    if (!document) throw new NotFoundException("Document not found");
    const own = !!viewer?.userId && document.uploadedBy === viewer.userId;
    const shared = document.currentRepository === DocumentRepository.CERTIFIED && (document.warrantyKind || "regular") === "regular";
    if (!isStaff(viewer) && !own && !shared) throw new NotFoundException("Document not found");
    // Someone else's Extended warranty is private, also from staff.
    if (!own && document.warrantyKind === "extended") throw new NotFoundException("Document not found");
    if (!(LIVE_REPOSITORIES as readonly string[]).includes(document.currentRepository)) {
      throw new BadRequestException(
        document.currentRepository === DocumentRepository.REJECTED
          ? "Our team rejected this warranty, so it can't be used for defects."
          : "This warranty was removed, so it can't be used for defects."
      );
    }
    if (document.processingStatus === ProcessingStatus.FAILED) {
      throw new BadRequestException(
        "We could not read this warranty, so it can't be used for defects. Please upload a clear PDF or contact support."
      );
    }
    if (document.processingStatus !== ProcessingStatus.PROCESSING_COMPLETE) {
      throw new BadRequestException("This warranty is still being read. Try again in a few minutes.");
    }
    return document;
  }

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
    // Shared library warranties (certified Regular) + the caller's own indexed uploads
    // (usable before review). Staff see the same library; other people's Extended stay private.
    const rows: Array<Record<string, any>> = await this.documentsRepo.query(
      `SELECT id, original_filename, make, model, year, year_to, warranty_type, warranty_kind, asset_type,
              current_repository::text AS repository, uploaded_by,
              COALESCE(
                NULLIF(metadata_json->>'vin', ''),
                NULLIF(master_schema_json->'vehicle'->'vin'->>'value', ''),
                NULLIF(metadata_json->>'chassis_id', ''),
                NULLIF(master_schema_json->'vehicle'->'chassis_id'->>'value', '')
              ) AS identifier
         FROM documents
        WHERE processing_status = $2
          AND COALESCE(make, '') <> ''
          AND COALESCE(model, '') <> ''
          AND (
                (current_repository = $1 AND warranty_kind = 'regular')
             OR (uploaded_by = $3 AND current_repository::text = ANY($4))
          )
        ORDER BY uploaded_at DESC`,
      [DocumentRepository.CERTIFIED, ProcessingStatus.PROCESSING_COMPLETE, viewer?.userId ?? null, [...LIVE_REPOSITORIES]]
    );

    const groups = new Map<
      string,
      {
        make: string;
        model: string;
        year: number | null;
        yearTo: number | null;
        years: string | null;
        vehicles: Array<{
          documentId: string;
          warrantyType: string;
          warrantyKind: string;
          assetType: string | null;
          yours: boolean;
          reviewed: boolean | null;
          originalFilename?: string;
          vinSuffix?: string | null;
        }>;
      }
    >();

    for (const d of rows) {
      const year = d.year === null || d.year === undefined ? null : Number(d.year);
      const yearTo = d.year_to === null || d.year_to === undefined ? null : Number(d.year_to);
      const key = `${this.normalizeMakeForGrouping(d.make)}|${this.normalizeModelForGrouping(d.model)}|${
        year ?? ""
      }|${yearTo ?? ""}`;
      if (!groups.has(key)) {
        groups.set(key, { make: d.make, model: d.model, year, yearTo, years: yearLabel(year, yearTo), vehicles: [] });
      }
      // Drivers get the vehicle and the id needed to file a defect, never the
      // uploader's file name or a VIN / chassis fragment.
      const yours = !!viewer?.userId && d.uploaded_by === viewer.userId;
      const common = {
        documentId: d.id,
        warrantyType: d.warranty_type || "standard",
        warrantyKind: d.warranty_kind || "regular",
        assetType: d.asset_type ?? null,
        yours,
        // Extended warranties are never reviewed: null, not "not reviewed yet".
        reviewed: (d.warranty_kind || "regular") === "extended" ? null : d.repository === DocumentRepository.CERTIFIED
      };
      groups.get(key)!.vehicles.push(
        staff || yours
          ? {
              ...common,
              originalFilename: d.original_filename,
              vinSuffix: d.identifier ? String(d.identifier).slice(-6) : null
            }
          : common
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
      `SELECT id, original_filename, make, model, year, year_to, warranty_type, warranty_kind, uploaded_by,
              current_repository, processing_status
         FROM documents
        WHERE current_repository IN ($1, $2)
          AND LOWER(make) LIKE $3
          -- Someone else's Extended warranty is private: it never counts.
          AND (warranty_kind = 'regular' OR uploaded_by = $4)
        ORDER BY uploaded_at DESC`,
      [DocumentRepository.CERTIFIED, DocumentRepository.PENDING_REVIEW, `%${firstWord}%`, userId ?? null]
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
      yearTo: number | null;
      warrantyType: string | null;
      warrantyKind: string;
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
        yearTo: toYear(r.year_to),
        warrantyType: (r.warranty_type as string | null) ?? null,
        warrantyKind: (r.warranty_kind as string | null) || "regular",
        uploadedBy: r.uploaded_by as string,
        repository: r.current_repository as string,
        processingStatus: r.processing_status as string
      }));

    const yearOk = (m: { year: number | null; yearTo: number | null }) =>
      year === undefined || coversYear(m.year, m.yearTo, year);
    const certified = matches.filter((m) => m.repository === DocumentRepository.CERTIFIED && yearOk(m));
    const available = certified.filter((m) => m.processingStatus === ProcessingStatus.PROCESSING_COMPLETE);
    // Act 2 failed: certified but never indexed. Not "processing" forever.
    const failed = certified.filter((m) => m.processingStatus === ProcessingStatus.FAILED);
    const processing = certified.filter(
      (m) => m.processingStatus !== ProcessingStatus.PROCESSING_COMPLETE && m.processingStatus !== ProcessingStatus.FAILED
    );
    // A pending upload often has no year extracted yet, so a missing year still counts.
    // An unreadable (failed) upload is not "waiting for review": it will never be usable.
    const pending = matches.filter(
      (m) =>
        m.repository === DocumentRepository.PENDING_REVIEW && m.processingStatus !== ProcessingStatus.FAILED &&
        (m.year === null || yearOk(m))
    );
    // The driver's own upload that is still being read: no need to upload it again.
    const ownReading = pending.filter(
      (m) => !!userId && m.uploadedBy === userId && m.processingStatus !== ProcessingStatus.PROCESSING_COMPLETE
    );

    // The driver's own upload is usable before review once it has been read.
    const ownReady = matches.filter(
      (m) =>
        !!userId && m.uploadedBy === userId && m.repository === DocumentRepository.PENDING_REVIEW &&
        m.processingStatus === ProcessingStatus.PROCESSING_COMPLETE && (m.year === null || yearOk(m))
    );

    let status: AvailabilityStatus;
    let docs: Match[];
    let message: string | undefined;
    if (available.length === 0 && ownReady.length > 0) {
      status = "available";
      docs = ownReady;
      message = ownReady.every((m) => m.warrantyKind === "extended")
        ? "Your Extended warranty is ready to use. You can create a defect now; it stays private to you."
        : "Your uploaded warranty is ready to use. You can create a defect now; our team is also reviewing it.";
    } else if (available.length > 0) {
      status = "available";
      docs = available;
    } else if (processing.length > 0) {
      status = "processing";
      docs = processing;
    } else if (ownReading.length > 0) {
      status = "processing";
      docs = ownReading;
      message = "Your upload is still being read. You can use it in a few minutes; you don't need to upload it again.";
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
      // so it cannot match by make. Do not tell them to upload it again. Only files that are
      // really still being read count: a finished file without a make will never match.
      if (userId) {
        const unread: Array<Record<string, any>> = await this.documentsRepo.query(
          `SELECT id, original_filename FROM documents
            WHERE uploaded_by = $1 AND current_repository = $2 AND make IS NULL
              AND processing_status::text NOT IN ('failed', 'processing_complete')
              AND uploaded_at > NOW() - INTERVAL '30 days'
            ORDER BY uploaded_at DESC LIMIT 5`,
          [userId, DocumentRepository.PENDING_REVIEW]
        );
        if (unread.length > 0) {
          status = "pending_review";
          message =
            "Your recent upload is still being read, so we can't match it to a vehicle yet. You don't need to upload it again.";
          docs = unread.map((r) => ({
            documentId: r.id, filename: r.original_filename, make: null, model: null, year: null, yearTo: null,
            warrantyType: null, warrantyKind: "regular", uploadedBy: userId,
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
          return { documentId: d.documentId, filename: d.filename, make: d.make, model: d.model, year: d.year,
                   yearTo: d.yearTo, years: yearLabel(d.year, d.yearTo) };
        }
        const own = !!userId && d.uploadedBy === userId;
        const vehicle = { make: d.make, model: d.model, year: d.year, yearTo: d.yearTo, years: yearLabel(d.year, d.yearTo),
                          warrantyType: d.warrantyType };
        if (d.repository === DocumentRepository.CERTIFIED) {
          // The id is what the defect form needs; nothing else about the upload.
          return { documentId: d.documentId, ...vehicle, ...(own ? { filename: d.filename } : {}) };
        }
        // Pending: the driver's own upload keeps its id; someone else's is a status only.
        const ready = d.processingStatus === ProcessingStatus.PROCESSING_COMPLETE;
        return own
          ? {
              documentId: d.documentId, filename: d.filename, ...vehicle,
              // Extended warranties are never reviewed: private to the driver.
              status: !ready ? "being read" : d.warrantyKind === "extended" ? "private" : "waiting for review",
              usable: ready
            }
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

  /**
   * Creates the defect AND immediately produces the first verdict.
   * With vehicleId: the driver's own Extended warranties for that vehicle are checked
   * first, then the Regular one (shared or their own upload); the best answer wins
   * (COVERED > POSSIBLY_COVERED > NOT_COVERED), and every warranty checked is listed.
   * With documentId: that one warranty, if the caller may use it.
   */
  async create(createDto: CreateDefectDto, userId: string, viewer?: DefectViewer) {
    const who: DefectViewer = viewer ?? { userId };
    if (!createDto.vehicleId && !createDto.documentId) {
      throw new BadRequestException("Choose a vehicle or a warranty.");
    }

    let vehicle: VehicleEntity | null = null;
    let targets: Array<{ document: DocumentEntity; kind: string; purchaseDate?: string | null }> = [];
    // The vehicle's warranties that could not be checked this time (still being read, or unreadable).
    let skippedWarranties: Array<{ documentId: string; warrantyKind: string;
                                   reason: "still_being_read" | "could_not_be_read" | "other_vin" }> = [];
    if (createDto.vehicleId) {
      vehicle = await this.vehiclesService.getOwned(createDto.vehicleId, userId);
      if (createDto.documentId) {
        // A specific warranty for this vehicle.
        const document = await this.loadUsableDocument(createDto.documentId, who);
        targets = [{ document, kind: document.warrantyKind || "regular" }];
      } else {
        const found = await this.vehiclesService.warrantiesFor(vehicle, userId);
        skippedWarranties = [...found.extended, ...(found.regular ? [found.regular] : [])]
          .filter((w) => !w.usable || w.vinMismatch)
          .map((w) => ({
            documentId: w.documentId,
            warrantyKind: found.extended.includes(w) ? "extended" : "regular",
            reason: w.vinMismatch
              ? ("other_vin" as const)
              : w.processingStatus === "failed" ? ("could_not_be_read" as const) : ("still_being_read" as const)
          }));
        const ids = [
          ...found.extended.filter((w) => w.usable && !w.vinMismatch).map((w) => w.documentId),
          ...(found.regular?.usable ? [found.regular.documentId] : [])
        ];
        if (ids.length === 0) {
          const extendedWaiting = found.extended.some((w) => !w.usable && w.processingStatus !== "failed");
          throw new BadRequestException({
            statusCode: 400,
            code: "no_usable_warranty",
            regularStatus: found.regularStatus,
            message: extendedWaiting
              ? "Your warranty for this vehicle is still being read. Try again in a few minutes."
              : [skippedNoteFor(skippedWarranties.filter((w) => w.reason === "other_vin")), found.message]
                  .filter(Boolean).join(" "),
            skippedWarranties
          });
        }
        for (const id of ids) {
          const document = await this.loadUsableDocument(id, who);
          targets.push({ document, kind: document.warrantyKind || "regular" });
        }
      }
    } else {
      const document = await this.loadUsableDocument(createDto.documentId!, who);
      targets = [{ document, kind: document.warrantyKind || "regular" }];
    }

    // Bought used (second-hand): the maker's (Regular) warranty runs from the date the asset
    // was first sold new, not from this owner's purchase. Extended plans keep their own start.
    const boughtUsed = createDto.boughtUsed ?? vehicle?.boughtUsed ?? false;
    const inServiceDate = boughtUsed ? createDto.inServiceDate ?? vehicle?.inServiceDate ?? null : null;
    const inServiceFor = (t: { kind: string }) => t.kind !== "extended" && !!inServiceDate;
    const purchaseFor = (t: { document: DocumentEntity; kind: string }) =>
      (inServiceFor(t) ? inServiceDate : null) ??
      createDto.purchaseDate ??
      (t.kind === "extended" ? t.document.ownerPurchaseDate ?? vehicle?.purchaseDate : vehicle?.purchaseDate) ??
      undefined;
    // For an Extended plan the date is usually the PLAN's start, not when the truck was bought.
    const planDate = (t: { document: DocumentEntity; kind: string }) =>
      t.kind === "extended" && !!(createDto.purchaseDate ?? t.document.ownerPurchaseDate);
    const mileage = createDto.currentMileage ?? vehicle?.currentMileage ?? undefined;

    // The id is chosen before the AI call so its cost can be tagged with it.
    const defectId = uuidv4();
    const checked: Array<{ documentId: string; warrantyKind: string; decision: string | null; reviewed: boolean | null; answer: any }> = [];
    let best: (typeof checked)[number] | null = null;
    // Extended plans are named by the plan's own title ("Keystone Fleet Assurance …"), so two
    // plans on one truck can be told apart. Only the driver's own files reach here.
    const extIds = targets.filter((t) => t.kind === "extended").map((t) => t.document.id);
    const planNames = new Map<string, string>(
      extIds.length
        ? (await this.defectsRepo.query(
            `SELECT id, NULLIF(TRIM(master_schema_json->'warranty_program'->>'program_name'), '') AS name
               FROM documents WHERE id = ANY($1::uuid[])`,
            [extIds]
          )).filter((r: any) => r.name).map((r: any) => [r.id, String(r.name).slice(0, 120)])
        : []
    );
    for (const t of targets) {
      const context = {
        eligibility: {
          purchase_date: purchaseFor(t), purchase_date_is_plan: planDate(t), current_mileage: mileage,
          warranty_kind: t.kind, bought_used: boughtUsed, purchase_date_is_in_service: inServiceFor(t)
        }
      };
      const answer = await this.callAi(createDto.reportedDefect, t.document.id, context, [], { defectId, userId });
      const decision = answer.primary_decision || answer.coverageDecision || null;
      const years = yearLabel(t.document.year, t.document.yearTo);
      const vehicleName = [t.document.make, t.document.model, years].filter(Boolean).join(" ");
      const entry = {
        documentId: t.document.id,
        warrantyKind: t.kind,
        // A name for each checked warranty, so a two-warranty answer can title both.
        title: t.kind === "extended"
          ? `Extended plan: ${planNames.get(t.document.id) || t.document.originalFilename || vehicleName || "your plan"}`
          : `Maker's warranty${vehicleName ? ` (${vehicleName})` : ""}`,
        make: t.document.make ?? null,
        model: t.document.model ?? null,
        years,
        decision,
        reviewed: t.kind === "extended" ? null : t.document.currentRepository === DocumentRepository.CERTIFIED,
        answer
      };
      checked.push(entry);
      if (!best || rankOf(decision) > rankOf(best.decision)) best = entry;
      // Covered by the first (Extended) warranty: no need to ask the next one.
      if (decision === "COVERED") break;
    }
    const winner = best!;
    const aiResponse = winner.answer;
    const decidingDoc = targets.find((t) => t.document.id === winner.documentId)!.document;
    // Each checked warranty keeps its own top clause, so the UI can show why a warranty said no.
    const checkedWarranties = checked.map(({ answer, ...rest }) => ({
      ...rest,
      message: answer?.user_message || answer?.answer || null,
      clause: topClause(answer)
    }));
    const decidedBy = winner.warrantyKind === "extended" ? "extended" : "regular";
    const skippedNote = skippedNoteFor(skippedWarranties);

    const defect = this.defectsRepo.create({
      id: defectId,
      documentId: decidingDoc.id,
      vehicleId: vehicle?.id ?? null,
      reportedDefect: createDto.reportedDefect,
      // The owner's own purchase date (the in-service date of a used asset is stored apart).
      purchaseDate: ((inServiceFor({ kind: winner.warrantyKind })
        ? createDto.purchaseDate ?? vehicle?.purchaseDate
        : purchaseFor({ document: decidingDoc, kind: winner.warrantyKind })) as any) ?? undefined,
      currentMileage: mileage,
      boughtUsed,
      inServiceDate,
      createdBy: userId,
      make: decidingDoc.make ?? vehicle?.make,
      model: decidingDoc.model ?? vehicle?.model,
      year: vehicle?.year ?? decidingDoc.year ?? undefined,
      warrantyType: decidingDoc.warrantyType,
      primaryDecision: aiResponse.primary_decision || aiResponse.coverageDecision,
      primaryComponent: aiResponse.clause_results?.[0]?.warranty_heading,
      primaryCoverageId: aiResponse.clause_results?.[0]?.coverage_id,
      overallConfidenceScore: aiResponse.overall_confidence_score ?? aiResponse.confidence,
      contextJson: {
        ...(aiResponse.context || { eligibility: { purchase_date: purchaseFor({ document: decidingDoc, kind: winner.warrantyKind }), current_mileage: mileage } }),
        checked_warranties: checkedWarranties,
        decided_by: decidedBy,
        skipped_warranties: skippedWarranties
      }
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
        content:
          (aiResponse.user_message || aiResponse.answer || "No answer generated.") + (skippedNote ? `\n\n${skippedNote}` : ""),
        evidenceJson: {
          ...aiResponse,
          checked_warranties: checkedWarranties,
          decided_by: decidedBy,
          skipped_warranties: skippedWarranties,
          skipped_note: skippedNote
        },
        confidenceScore: aiResponse.overall_confidence_score ?? aiResponse.confidence
      })
    );

    return {
      ...saved,
      checkedWarranties,
      decidedBy,
      skippedWarranties,
      skippedNote,
      messages: [userMessage, assistantMessage]
    };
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

  async addMessage(defectId: string, content: string, userId: string, viewer?: DefectViewer) {
    const defect = await this.defectsRepo.findOne({ where: { id: defectId, createdBy: userId } });
    if (!defect) {
      throw new NotFoundException(`Defect with id ${defectId} not found`);
    }
    const [doc] = await this.documentsRepo.query(
      `SELECT current_repository::text AS repo, warranty_kind, uploaded_by FROM documents WHERE id = $1`, [defect.documentId]
    );
    // Someone else's Extended warranty is private, also from staff (it may have become
    // Extended after this defect was filed, e.g. a reviewer marked it).
    if (doc && doc.warranty_kind === "extended" && doc.uploaded_by !== userId) {
      throw new NotFoundException("Document not found");
    }
    const stillUsable =
      !!doc &&
      (LIVE_REPOSITORIES as readonly string[]).includes(doc.repo) &&
      (isStaff(viewer) || doc.uploaded_by === userId ||
        (doc.repo === DocumentRepository.CERTIFIED && (doc.warranty_kind || "regular") === "regular"));
    if (doc && !stillUsable) {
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

    // Keep which warranties were checked when the AI returns a fresh context.
    const prev = (defect.contextJson || {}) as Record<string, unknown>;
    defect.contextJson = aiResponse.context
      ? {
          ...aiResponse.context,
          checked_warranties: prev.checked_warranties,
          decided_by: prev.decided_by,
          skipped_warranties: prev.skipped_warranties
        }
      : defect.contextJson;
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
