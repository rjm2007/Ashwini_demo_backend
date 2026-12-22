import { checkYearRange, lastYear, overlapsYearsSql, toYear, yearLabel } from "../../common/model-years";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GatewayTimeoutException,
  Injectable,
  Logger,
  NotFoundException
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { REVIEW_CHECKLIST_KEYS } from "./dto/reviewer-approve.dto";
import { DataSource, EntityManager, In, Repository } from "typeorm";
import { UserRole } from "../../common/enums/user-role.enum";
import { normalizeMake, normalizeModel, vehicleKey } from "../../common/vehicle-key";
import { DETECTED_VIN_SQL, LOOKS_EXTENDED_SQL } from "../../common/warranty-kind";
import { DocumentsService } from "../documents/documents.service";
import { DocumentEntity } from "../documents/entities/document.entity";
import { DocumentRepository, ProcessingStatus } from "../documents/entities/document-status.enum";
import { ReviewEntity, ReviewFinalStatus } from "./entities/review.entity";
import { UpdateMetadataDto } from "./dto/update-metadata.dto";
import { S3Service } from "../documents/s3.service";
import {
  AI_TIMEOUT,
  AI_TIMEOUT_MESSAGE,
  aiFetch,
  aiServiceUrl,
  isTimeoutError
} from "../../common/ai/ai-service";

/** Repositories a document may be archived from (and so restored to). */
const RESTORABLE = new Set<string>([
  DocumentRepository.PENDING_REVIEW,
  DocumentRepository.REVIEWER_APPROVED,
  DocumentRepository.CERTIFIED,
  DocumentRepository.REJECTED
]);

export const YEAR_REQUIRED_MESSAGE = "Enter the model year before approving.";

type Caller = { userId?: string; role?: string };

interface VehicleCandidate {
  id: string;
  originalFilename: string;
  make: string | null;
  model: string | null;
  year: number | null;
  yearTo?: number | null;
}

/** Thrown inside a transaction so the duplicate is recorded AFTER the rollback. */
class VehicleDuplicateError extends Error {
  constructor(
    readonly doc: Pick<DocumentEntity, "id" | "originalFilename" | "make" | "model" | "year">,
    readonly existing: VehicleCandidate
  ) {
    super("vehicle duplicate");
  }
}

@Injectable()
export class ReviewService {
  private readonly logger = new Logger(ReviewService.name);

  constructor(
    @InjectRepository(ReviewEntity)
    private readonly reviewRepository: Repository<ReviewEntity>,
    @InjectRepository(DocumentEntity)
    private readonly documentsRepository: Repository<DocumentEntity>,
    private readonly documentsService: DocumentsService,
    private readonly s3Service: S3Service,
    private readonly dataSource: DataSource
  ) {}

  async getPendingDocuments(role: UserRole) {
    // Source of truth is the documents table: a doc enters the queue
    // as soon as the AI pipeline marks it ready_for_review. The review
    // row is created lazily when someone takes the first action.
    // Uploads are indexed straight after reading (so the uploader can use them), so a
    // document waiting for review may already be indexing or fully processed.
    const reviewable = [
      ProcessingStatus.AWAITING_CERTIFICATION,
      ProcessingStatus.READY_FOR_REVIEW,
      ProcessingStatus.SCHEMA_EXTRACTION,
      ProcessingStatus.EMBEDDING,
      ProcessingStatus.PROCESSING_COMPLETE
    ];
    const documents = await this.documentsRepository.find({
      // Only Regular warranties are reviewed; Extended ones are private to their owner.
      where: reviewable.map((processingStatus) => ({
        processingStatus,
        currentRepository: DocumentRepository.PENDING_REVIEW,
        warrantyKind: "regular"
      })),
      order: { uploadedAt: "DESC" }
    });
    const vinRows: Array<{ id: string; vin: string | null; looks_extended: boolean }> = documents.length
      ? await this.dataSource.query(
          `SELECT d.id, ${DETECTED_VIN_SQL} AS vin, ${LOOKS_EXTENDED_SQL} AS looks_extended
             FROM documents d WHERE d.id = ANY($1::uuid[])`,
          [documents.map((d) => d.id)]
        )
      : [];
    const detectedVin = new Map(vinRows.map((r) => [r.id, r.vin]));
    const looksExtended = new Map(vinRows.map((r) => [r.id, !!r.looks_extended]));
    // Show (and let staff search) the uploader by name, not by account id.
    const uploaderIds = [...new Set(documents.map((d) => d.uploadedBy).filter(Boolean))];
    const nameRows: Array<{ id: string; name: string | null }> = uploaderIds.length
      ? await this.dataSource.query(`SELECT id, name FROM users WHERE id = ANY($1::uuid[])`, [uploaderIds])
      : [];
    const uploaderName = new Map(nameRows.map((r) => [r.id, r.name]));

    const documentIds = documents.map((doc) => doc.id);
    const reviews =
      documentIds.length === 0
        ? []
        : await this.reviewRepository.find({ where: { documentId: In(documentIds) } });
    const reviewByDocId = new Map(reviews.map((review) => [review.documentId, review]));

    const items = documents.map((doc) => ({
      documentId: doc.id,
      originalFilename: doc.originalFilename,
      make: doc.make ?? null,
      model: doc.model ?? null,
      year: doc.year ?? null,
      yearTo: doc.yearTo ?? null,
      years: yearLabel(doc.year, doc.yearTo),
      warrantyType: doc.warrantyType ?? null,
      warrantyKind: doc.warrantyKind || "regular",
      assetType: doc.assetType ?? null,
      vin: doc.ownerVin ?? null,
      vinDetected: !!detectedVin.get(doc.id),
      uploadedBy: doc.uploadedBy ?? null,
      uploaderName: (doc.uploadedBy && uploaderName.get(doc.uploadedBy)) || null,
      // Red flag for the reviewer: a VIN in a warranty marked Regular (shared once certified).
      // Stays on even when the uploader answered "Regular": the reviewer decides.
      vinFoundButRegular: (doc.warrantyKind || "regular") === "regular" && !!detectedVin.get(doc.id),
      // Red flag too: the AI read it as an Extended plan / service contract ("Extended Service Contract").
      looksExtended: (doc.warrantyKind || "regular") === "regular" && !!looksExtended.get(doc.id),
      ownerConfirmedKind: !!doc.kindConfirmed,
      processingStatus: doc.processingStatus,
      usableByOwner: doc.processingStatus === ProcessingStatus.PROCESSING_COMPLETE,
      country: doc.country ?? null,
      finalStatus: reviewByDocId.get(doc.id)?.finalStatus ?? ReviewFinalStatus.IN_REVIEW,
      updatedAt: reviewByDocId.get(doc.id)?.updatedAt ?? doc.updatedAt
    }));

    // Admins also do the reviewer step, so they see both stages.
    const visibleStatuses =
      role === UserRole.ADMIN
        ? new Set<string>([ReviewFinalStatus.IN_REVIEW, ReviewFinalStatus.REVIEWER_APPROVED])
        : new Set<string>([ReviewFinalStatus.IN_REVIEW]);

    const filtered = items.filter((item) => visibleStatuses.has(item.finalStatus));
    // Two uploads of the same warranty waiting at once (e.g. two drivers, same truck): the
    // duplicate rule only bites at certification, so flag each one with its twins now.
    const sameVehicle = (a: DocumentEntity, b: DocumentEntity) => {
      const aFrom = toYear(a.year), bFrom = toYear(b.year);
      return a.id !== b.id &&
        !!normalizeMake(a.make) && normalizeMake(a.make) === normalizeMake(b.make) &&
        !!normalizeModel(a.model) && normalizeModel(a.model) === normalizeModel(b.model) &&
        (aFrom === null || bFrom === null ||
          (aFrom <= (lastYear(b.year, b.yearTo) ?? bFrom) && (lastYear(a.year, a.yearTo) ?? aFrom) >= bFrom));
    };
    const byId = new Map(documents.map((d) => [d.id, d]));
    const shown = new Set(filtered.map((i) => i.documentId));
    for (const item of filtered as Array<(typeof filtered)[number] & { alsoPending?: unknown[] }>) {
      const doc = byId.get(item.documentId)!;
      item.alsoPending = documents
        .filter((other) => shown.has(other.id) && sameVehicle(doc, other))
        .map((other) => ({
          documentId: other.id,
          originalFilename: other.originalFilename,
          uploaderName: (other.uploadedBy && uploaderName.get(other.uploadedBy)) || null,
          years: yearLabel(other.year, other.yearTo)
        }));
    }
    this.logger.log(
      `getPendingDocuments role=${role} totalReady=${documents.length} returned=${filtered.length}`
    );
    return filtered;
  }

  /**
   * Edit the reviewed fields. While the document is pending review, reviewers and
   * admins may edit. Once certified, only admins may, the duplicate rule is
   * re-checked under the vehicle lock, and the Qdrant payload is re-synced.
   * Rejected and archived documents cannot be edited.
   */
  async updateMetadata(documentId: string, metadata: UpdateMetadataDto, caller: Caller = {}) {
    const touchesVehicle =
      metadata.make !== undefined || metadata.model !== undefined || metadata.year !== undefined ||
      metadata.yearTo !== undefined;
    const touchesPayload = touchesVehicle || metadata.vin !== undefined || metadata.chassisId !== undefined;
    let wasCertified = false;

    try {
      await this.dataSource.transaction(async (manager) => {
        const document = await this.lockDocument(manager, documentId);
        const repo = document.currentRepository;
        if (repo === DocumentRepository.CERTIFIED) {
          if (caller.role !== UserRole.ADMIN) {
            throw new ForbiddenException("Only an admin can edit a certified warranty.");
          }
          wasCertified = true;
        } else if (repo !== DocumentRepository.PENDING_REVIEW) {
          throw new ConflictException(`This document is ${repo}, so its details can't be edited.`);
        }

        const clean = (v?: string) => (v === undefined ? undefined : v.trim());
        const next = {
          make: clean(metadata.make) ?? document.make,
          model: clean(metadata.model) ?? document.model,
          year: metadata.year ?? document.year,
          yearTo: metadata.yearTo !== undefined ? metadata.yearTo : document.yearTo ?? null,
          warrantyType: clean(metadata.warrantyType) ?? document.warrantyType,
          country: clean(metadata.country) ?? document.country
        };
        // One warranty for several model years: last year after the first, at most 30 years.
        next.yearTo = checkYearRange(next.year, next.yearTo);

        if (wasCertified && touchesVehicle) {
          // A certified warranty must keep a full make + model + year.
          this.assertApprovable({ ...document, ...next } as DocumentEntity);
          await this.lockVehicle(manager, next.make, next.model, next.year);
          await this.assertNotVehicleDuplicate(manager, { ...document, ...next } as DocumentEntity);
        }

        const existingMeta = (document.metadataJson as Record<string, unknown>) || {};
        const metaPatch: Record<string, unknown> = {
          ...(metadata.vin !== undefined ? { vin: metadata.vin.trim() } : {}),
          ...(metadata.chassisId !== undefined ? { chassis_id: metadata.chassisId.trim() } : {}),
          ...(metadata.purchase_date !== undefined ? { purchase_date: metadata.purchase_date } : {}),
          ...(metadata.current_mileage !== undefined ? { current_mileage: metadata.current_mileage } : {})
        };

        await manager.update(DocumentEntity, { id: documentId }, {
          make: next.make,
          model: next.model,
          year: next.year,
          yearTo: next.yearTo,
          warrantyType: next.warrantyType,
          country: next.country,
          ...(Object.keys(metaPatch).length ? { metadataJson: { ...existingMeta, ...metaPatch } } : {})
        } as any);

        if (touchesPayload) {
          const vin = (metaPatch.vin as string | undefined) ?? null;
          const chassisId = (metaPatch.chassis_id as string | undefined) ?? null;
          await manager.query(
            `UPDATE documents
             SET master_schema_json = jsonb_set(
               jsonb_set(
                 jsonb_set(
                   jsonb_set(
                     jsonb_set(
                       COALESCE(master_schema_json, '{"vehicle":{}}'::jsonb),
                       '{vehicle,vin}',
                       CASE WHEN $2::text IS NOT NULL
                         THEN jsonb_build_object('value',$2,'status','extracted','confidence',1.0,'page',null)
                         ELSE COALESCE(master_schema_json->'vehicle'->'vin', 'null'::jsonb) END
                     ),
                     '{vehicle,chassis_id}',
                     CASE WHEN $3::text IS NOT NULL
                       THEN jsonb_build_object('value',$3,'status','extracted','confidence',1.0,'page',null)
                       ELSE COALESCE(master_schema_json->'vehicle'->'chassis_id', 'null'::jsonb) END
                   ),
                   '{vehicle,make}',
                   CASE WHEN $4::text IS NOT NULL
                     THEN jsonb_build_object('value',$4,'status','extracted','confidence',1.0,'page',null)
                     ELSE COALESCE(master_schema_json->'vehicle'->'make', 'null'::jsonb) END
                 ),
                 '{vehicle,model}',
                 CASE WHEN $5::text IS NOT NULL
                   THEN jsonb_build_object('value',$5,'status','extracted','confidence',1.0,'page',null)
                   ELSE COALESCE(master_schema_json->'vehicle'->'model', 'null'::jsonb) END
               ),
               '{vehicle,model_year}',
               CASE WHEN $6::int IS NOT NULL
                 THEN jsonb_build_object('value',$6,'status','extracted','confidence',1.0,'page',null)
                 ELSE COALESCE(master_schema_json->'vehicle'->'model_year', 'null'::jsonb) END
             ),
             required_fields_missing = NOT (
               COALESCE($4::text, make, '') <> ''
               AND (document_type = 'coverage_code_table' OR COALESCE($5::text, model, '') <> '')
             )
             WHERE id = $1`,
            [documentId, vin, chassisId, next.make ?? null, next.model ?? null, next.year ?? null]
          );
        }
      });
    } catch (err) {
      await this.rethrowDuplicate(err, caller.userId);
    }

    if (wasCertified && touchesPayload) {
      await this.syncVehiclePayload(documentId);
    }
    return this.documentsService.getDocument(documentId);
  }

  /** Step 1 of 2. Reviewers and admins may do it; it records who did. */
  async reviewerApprove(documentId: string, userId: string, comment?: string, checklist?: Record<string, unknown>) {
    this.logger.log(`reviewerApprove start documentId=${documentId} userId=${userId}`);
    // The review checklist (sent by the review screen): when sent, every item must be ticked.
    if (checklist !== undefined && checklist !== null) {
      const unticked = REVIEW_CHECKLIST_KEYS.filter((k) => checklist[k] !== true);
      if (unticked.length) {
        throw new BadRequestException({
          message: "Tick every item on the review checklist before approving.",
          code: "checklist_incomplete",
          unticked
        });
      }
    }
    let saved!: ReviewEntity;
    try {
      saved = await this.dataSource.transaction(async (manager) => {
        const document = await this.lockDocument(manager, documentId);
        const review = await this.getOrCreateReview(manager, documentId);
        if (document.currentRepository !== DocumentRepository.PENDING_REVIEW) {
          throw new ConflictException(
            `This document is ${document.currentRepository}; only documents waiting for review can be approved.`
          );
        }
        this.assertRead(document);
        if (review.finalStatus !== ReviewFinalStatus.IN_REVIEW) {
          throw new ConflictException(
            review.finalStatus === ReviewFinalStatus.REVIEWER_APPROVED
              ? "This document is already approved by a reviewer. An admin can certify it now."
              : `This document is ${review.finalStatus}; it can't be approved again.`
          );
        }
        this.assertApprovable(document);
        // Refuse early: approving a duplicate would only fail later at certification.
        await this.lockVehicle(manager, document.make, document.model, document.year);
        await this.assertNotVehicleDuplicate(manager, document);

        review.reviewerId = userId;
        review.reviewerApprovedAt = new Date();
        review.reviewerComment = comment;
        review.finalStatus = ReviewFinalStatus.REVIEWER_APPROVED;
        if (checklist) {
          // Record what the reviewer confirmed (shown in the staff history).
          const record = { ...Object.fromEntries(REVIEW_CHECKLIST_KEYS.map((k) => [k, true])), at: new Date().toISOString() };
          await manager.query(
            `UPDATE documents SET metadata_json = COALESCE(metadata_json, '{}'::jsonb) || jsonb_build_object('reviewChecklist', $2::jsonb)
             WHERE id = $1`,
            [documentId, JSON.stringify(record)]
          );
        }
        return manager.save(ReviewEntity, review);
      });
    } catch (err) {
      await this.rethrowDuplicate(err, userId);
    }
    this.logger.log(`reviewerApprove saved documentId=${documentId} finalStatus=${saved.finalStatus}`);

    await this.setQdrantRepository(documentId, DocumentRepository.REVIEWER_APPROVED);
    return saved;
  }

  /** Step 2 of 2: certify. Admin only (enforced by the controller), and only after step 1. */
  async adminApprove(documentId: string, userId: string, comment?: string) {
    this.logger.log(`adminApprove start documentId=${documentId} userId=${userId}`);
    let saved!: ReviewEntity;
    let alreadyIndexed = false;
    try {
      saved = await this.dataSource.transaction(async (manager) => {
        const document = await this.lockDocument(manager, documentId);
        const review = await this.getOrCreateReview(manager, documentId);
        if (document.currentRepository !== DocumentRepository.PENDING_REVIEW) {
          throw new ConflictException(
            document.currentRepository === DocumentRepository.CERTIFIED
              ? "This document is already certified."
              : `This document is ${document.currentRepository}, so it can't be certified.`
          );
        }
        if (review.finalStatus !== ReviewFinalStatus.REVIEWER_APPROVED) {
          throw new ConflictException(
            "This document must be approved as reviewer first. An admin can do that step too, then certify."
          );
        }
        this.assertRead(document);
        this.assertApprovable(document);
        await this.lockVehicle(manager, document.make, document.model, document.year);
        // Duplicate vehicle check BEFORE any S3 move or state change.
        await this.assertNotVehicleDuplicate(manager, document);
        const warrantyType = await this.determineWarrantyType(manager, document);

        const toKey = `certified/${document.country || "unknown"}/${document.make || "unknown"}/${document.model || "unknown"}/${document.year || "unknown"}/${documentId}/original.pdf`;
        await this.moveToCertified(document, toKey);

        await manager.update(DocumentEntity, { id: documentId }, {
          s3Path: toKey,
          currentRepository: DocumentRepository.CERTIFIED,
          warrantyType,
          duplicateOf: null,
          // Certifying is the team's confirmation of the kind (Regular = shared in the library).
          kindConfirmed: true
        });
        alreadyIndexed = (
          [ProcessingStatus.PROCESSING_COMPLETE, ProcessingStatus.SCHEMA_EXTRACTION, ProcessingStatus.EMBEDDING] as string[]
        ).includes(document.processingStatus);
        review.adminId = userId;
        review.adminApprovedAt = new Date();
        review.adminComment = comment;
        review.finalStatus = ReviewFinalStatus.CERTIFIED;
        return manager.save(ReviewEntity, review);
      });
    } catch (err) {
      await this.rethrowDuplicate(err, userId);
    }
    this.logger.log(`adminApprove certified documentId=${documentId}`);

    try {
      await this.setQdrantRepository(documentId, DocumentRepository.CERTIFIED);
    } catch (err: any) {
      this.logger.warn(`adminApprove Qdrant flip skipped (Act 2 will index): ${err?.message ?? err}`);
    }
    // Act 2 labels its points with the repository Postgres has when it writes them,
    // so a document still indexing ends up "certified" too.
    if (alreadyIndexed) {
      this.logger.log(`adminApprove ${documentId} already indexed: repository relabelled, no second Act 2`);
      return saved;
    }

    const processPath = `/internal/process/${documentId}`;
    this.logger.log(`adminApprove triggering Act 2 -> ${aiServiceUrl(processPath)}`);
    aiFetch(processPath, { method: "POST" }, AI_TIMEOUT.TRIGGER)
      .then((res) => {
        if (!res.ok) this.logger.warn(`Act 2 trigger returned ${res.status} for ${documentId}`);
        else this.logger.log(`Act 2 trigger accepted for ${documentId}`);
      })
      .catch((err) => this.logger.error(`Act 2 trigger failed for ${documentId}: ${err?.message ?? err}`));

    return saved;
  }

  /** Allowed while waiting for review, including after the reviewer step, never after certification. */
  async reject(documentId: string, userId: string, reason: string) {
    this.logger.log(`reject start documentId=${documentId} userId=${userId}`);
    const saved = await this.dataSource.transaction(async (manager) => {
      const document = await this.lockDocument(manager, documentId);
      const review = await this.getOrCreateReview(manager, documentId);
      const rejectable =
        document.currentRepository === DocumentRepository.PENDING_REVIEW &&
        (review.finalStatus === ReviewFinalStatus.IN_REVIEW ||
          review.finalStatus === ReviewFinalStatus.REVIEWER_APPROVED);
      if (!rejectable) {
        throw new ConflictException(
          document.currentRepository === DocumentRepository.CERTIFIED
            ? "A certified warranty can't be rejected. Use Delete (archive) instead."
            : `This document is ${document.currentRepository === DocumentRepository.PENDING_REVIEW ? review.finalStatus : document.currentRepository}, so it can't be rejected.`
        );
      }
      const toKey = `rejected-archive/${documentId}/original.pdf`;
      await this.s3Service.moveObject(document.s3Path, toKey);
      await manager.update(DocumentEntity, { id: documentId }, {
        s3Path: toKey,
        currentRepository: DocumentRepository.REJECTED
      });
      review.rejectedBy = userId;
      review.rejectionReason = reason;
      review.finalStatus = ReviewFinalStatus.REJECTED;
      return manager.save(ReviewEntity, review);
    });
    await this.setQdrantRepository(documentId, DocumentRepository.REJECTED);
    this.logger.log(`reject done documentId=${documentId}`);
    return saved;
  }

  /**
   * Archive = "delete" for admins and reviewers. The document leaves chat search, the
   * defect panel, the duplicate checks and the default documents list, but its row,
   * file and drivers' past defects are kept so an admin can restore it.
   */
  async archive(documentId: string, userId: string, reason?: string) {
    const from = await this.dataSource.transaction(async (manager) => {
      const document = await this.lockDocument(manager, documentId);
      if (document.currentRepository === DocumentRepository.ARCHIVED) {
        throw new ConflictException("This document is already archived.");
      }
      const origin = RESTORABLE.has(document.currentRepository)
        ? document.currentRepository
        : DocumentRepository.PENDING_REVIEW;
      const meta = (document.metadataJson as Record<string, any>) || {};
      await manager.update(DocumentEntity, { id: documentId }, {
        currentRepository: DocumentRepository.ARCHIVED,
        archivedFrom: origin,
        // Audit trail only; restore reads the archived_from column.
        metadataJson: {
          ...meta,
          archive: {
            from: origin,
            by: userId,
            at: new Date().toISOString(),
            reason: (reason || "").trim().slice(0, 500) || null
          }
        } as any
      });
      // Pins go with the document: it left the library. Kept pins would come back on
      // restore and could push a driver past the pin limit.
      await manager.query(`DELETE FROM warranty_pins WHERE document_id = $1`, [documentId]);
      return origin;
    });
    await this.setQdrantRepository(documentId, DocumentRepository.ARCHIVED);
    this.logger.warn(`document archived documentId=${documentId} by=${userId} from=${from}`);
    return { documentId, currentRepository: DocumentRepository.ARCHIVED };
  }

  /**
   * Admin only: put an archived document back where it was. It goes back to
   * certified only if its review row really is certified; otherwise to pending review.
   */
  async restore(documentId: string, userId: string) {
    let to!: DocumentRepository;
    try {
      to = await this.dataSource.transaction(async (manager) => {
        const document = await this.lockDocument(manager, documentId);
        if (document.currentRepository !== DocumentRepository.ARCHIVED) {
          throw new ConflictException("Only archived documents can be restored.");
        }
        const review = await manager.findOne(ReviewEntity, { where: { documentId } });
        let target: DocumentRepository;
        switch (document.archivedFrom) {
          case DocumentRepository.CERTIFIED:
            target =
              review?.finalStatus === ReviewFinalStatus.CERTIFIED
                ? DocumentRepository.CERTIFIED
                : DocumentRepository.PENDING_REVIEW;
            break;
          case DocumentRepository.REJECTED:
            target =
              review?.finalStatus === ReviewFinalStatus.REJECTED
                ? DocumentRepository.REJECTED
                : DocumentRepository.PENDING_REVIEW;
            break;
          default:
            // pending_review, reviewer_approved (a review stage, not a place), unknown or missing.
            target = DocumentRepository.PENDING_REVIEW;
        }
        if (target === DocumentRepository.CERTIFIED) {
          // While it was archived, someone may have certified a warranty for the same truck.
          await this.lockVehicle(manager, document.make, document.model, document.year);
          await this.assertNotVehicleDuplicate(manager, document);
        }
        const meta = (document.metadataJson as Record<string, any>) || {};
        const { archive, ...rest } = meta;
        await manager.update(DocumentEntity, { id: documentId }, {
          currentRepository: target,
          archivedFrom: null,
          metadataJson: {
            ...rest,
            lastArchive: { ...(archive || {}), restoredBy: userId, restoredAt: new Date().toISOString(), restoredTo: target }
          } as any
        });
        return target;
      });
    } catch (err) {
      await this.rethrowDuplicate(err, userId);
    }
    await this.setQdrantRepository(documentId, to);
    this.logger.log(`document restored documentId=${documentId} by=${userId} to=${to}`);
    return { documentId, currentRepository: to };
  }

  async getReviewState(documentId: string, role?: string) {
    // Returns current workflow state for detail page button visibility.
    const document = await this.documentsService.getDocument(documentId);
    if (document.warrantyKind === "extended") throw new NotFoundException("Document not found");
    const review = await this.reviewRepository.findOne({ where: { documentId } });
    const finalStatus = review?.finalStatus ?? ReviewFinalStatus.IN_REVIEW;
    const isPendingRepository = document.currentRepository === DocumentRepository.PENDING_REVIEW;
    const isStaff = role === UserRole.ADMIN || role === UserRole.REVIEWER;

    return {
      documentId: document.id,
      currentRepository: document.currentRepository,
      processingStatus: document.processingStatus,
      finalStatus,
      reviewerId: review?.reviewerId ?? null,
      missingForApproval: this.missingFields(document),
      // Step 1: reviewers AND admins (an admin may do both steps).
      canReviewerApprove: isStaff && isPendingRepository && finalStatus === ReviewFinalStatus.IN_REVIEW,
      // Step 2: admins only, and only after step 1.
      canAdminApprove:
        role === UserRole.ADMIN && isPendingRepository && finalStatus === ReviewFinalStatus.REVIEWER_APPROVED,
      canReject:
        isStaff &&
        isPendingRepository &&
        (finalStatus === ReviewFinalStatus.IN_REVIEW || finalStatus === ReviewFinalStatus.REVIEWER_APPROVED)
    };
  }

  // ── helpers ────────────────────────────────────────────────────────────

  private missingFields(doc: Pick<DocumentEntity, "make" | "model" | "year" | "documentType">): string[] {
    const missing: string[] = [];
    if (!doc.make || !String(doc.make).trim()) missing.push("make");
    if (doc.documentType !== "coverage_code_table" && (!doc.model || !String(doc.model).trim())) missing.push("model");
    if (doc.year === null || doc.year === undefined) missing.push("year");
    return missing;
  }

  /** Make, model (except coverage code tables) and year are required to approve or certify. */
  private assertApprovable(doc: DocumentEntity) {
    const missing = this.missingFields(doc);
    if (missing.length === 0) return;
    if (missing.length === 1 && missing[0] === "year") {
      throw new BadRequestException(YEAR_REQUIRED_MESSAGE);
    }
    throw new BadRequestException(
      `Enter the ${missing.join(", ")} before approving.`.replace(/, (?=[^,]*$)/, " and ")
    );
  }

  /** A warranty must have been read (Act 1 done) before anyone approves or certifies it. */
  private assertRead(document: DocumentEntity) {
    const read = [
      ProcessingStatus.AWAITING_CERTIFICATION,
      ProcessingStatus.READY_FOR_REVIEW,
      ProcessingStatus.SCHEMA_EXTRACTION,
      ProcessingStatus.EMBEDDING,
      ProcessingStatus.PROCESSING_COMPLETE
    ];
    if (!read.includes(document.processingStatus)) {
      throw new ConflictException(
        document.processingStatus === ProcessingStatus.FAILED
          ? "This warranty could not be read, so it can't be approved. Reject it or ask for a clear copy."
          : "This warranty is still being read. Try again in a few minutes."
      );
    }
  }

  private async lockDocument(manager: EntityManager, documentId: string): Promise<DocumentEntity> {
    const document = await manager.findOne(DocumentEntity, {
      where: { id: documentId },
      lock: { mode: "pessimistic_write" }
    });
    // Extended warranties are private and never reviewed, approved, rejected or archived by staff.
    if (!document || document.warrantyKind === "extended") throw new NotFoundException("Document not found");
    return document;
  }

  /**
   * Serialises every check-then-change for one normalized make|model. The year is not
   * in the key: a 2019-2023 warranty and a 2021 one clash, so they must share the lock.
   */
  private async lockVehicle(manager: EntityManager, make?: string | null, model?: string | null, year?: number | null) {
    const key = vehicleKey(make, model, year);
    if (!key) return;
    const makeModel = key.slice(0, key.lastIndexOf("|"));
    await manager.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`vehicle:${makeModel}`]);
  }

  private async getOrCreateReview(manager: EntityManager, documentId: string): Promise<ReviewEntity> {
    const existing = await manager.findOne(ReviewEntity, {
      where: { documentId },
      lock: { mode: "pessimistic_write" }
    });
    if (existing) return existing;
    await manager.query(
      `INSERT INTO reviews (document_id, final_status) VALUES ($1, 'in_review') ON CONFLICT (document_id) DO NOTHING`,
      [documentId]
    );
    return (await manager.findOne(ReviewEntity, {
      where: { documentId },
      lock: { mode: "pessimistic_write" }
    }))!;
  }

  private async moveToCertified(document: DocumentEntity, toKey: string) {
    this.logger.log(`adminApprove moving s3 ${document.s3Path} -> ${toKey}`);
    const sourceExists = await this.s3Service.objectExists(document.s3Path);
    const destExists = await this.s3Service.objectExists(toKey);
    if (destExists) {
      this.logger.log(`adminApprove: file already at destination ${toKey}, skipping move`);
    } else if (sourceExists) {
      await this.s3Service.moveObject(document.s3Path, toKey);
    } else {
      const altKey = document.s3Path.replace("pending-review/", "private-session/");
      if (await this.s3Service.objectExists(altKey)) {
        this.logger.warn(`adminApprove: source at alternate path ${altKey}, moving from there`);
        await this.s3Service.moveObject(altKey, toKey);
      } else {
        this.logger.error(`adminApprove: source file not found at ${document.s3Path} or ${altKey}`);
        throw new NotFoundException(`Source file not found in S3 for document ${document.id}`);
      }
    }
  }

  /**
   * Certified documents (other than `doc`) with the same normalized make + model +
   * year. VIN / chassis are ignored (owner's rule). Only light columns of the
   * certified rows of that year are read.
   */
  private async findCertifiedSameVehicle(
    manager: EntityManager,
    doc: Pick<DocumentEntity, "id" | "make" | "model" | "year"> & { warrantyKind?: string; yearTo?: number | null }
  ): Promise<VehicleCandidate[]> {
    // The duplicate rule is for Regular warranties only: two owners of the same model
    // each keep their own Extended warranty.
    if ((doc.warrantyKind || "regular") !== "regular") return [];
    const myMake = normalizeMake(doc.make);
    const myModel = normalizeModel(doc.model);
    if (!myMake || doc.year === null || doc.year === undefined) return [];
    const rows: Array<Record<string, any>> = await manager.query(
      `SELECT d.id, d.original_filename, d.make, d.model, d.year, d.year_to
         FROM documents d
        WHERE d.current_repository = 'certified' AND d.warranty_kind = 'regular' AND d.id <> $1
          AND ${overlapsYearsSql("d", "$2", "$3")}
        ORDER BY d.uploaded_at ASC`,
      [doc.id, doc.year, doc.yearTo ?? doc.year]
    );
    return rows
      .map((r) => ({
        id: r.id as string,
        originalFilename: r.original_filename as string,
        make: r.make as string | null,
        model: r.model as string | null,
        year: r.year === null || r.year === undefined ? null : Number(r.year),
        yearTo: toYear(r.year_to)
      }))
      .filter((c) => normalizeMake(c.make) === myMake && normalizeModel(c.model) === myModel);
  }

  /** Throws VehicleDuplicateError (turned into a 409 after rollback by rethrowDuplicate). */
  private async assertNotVehicleDuplicate(manager: EntityManager, doc: DocumentEntity): Promise<void> {
    const [existing] = await this.findCertifiedSameVehicle(manager, doc);
    if (existing) throw new VehicleDuplicateError(doc, existing);
  }

  private async rethrowDuplicate(err: unknown, userId?: string): Promise<never> {
    if (!(err instanceof VehicleDuplicateError)) throw err;
    const { doc, existing } = err;
    this.logger.warn(
      `vehicle duplicate blocked documentId=${doc.id} existingId=${existing.id} make=${doc.make} model=${doc.model} year=${doc.year}`
    );
    await this.documentsRepository.update(doc.id, { duplicateOf: existing.id }).catch(() => undefined);
    await this.documentsService.recordDuplicateEvent({
      kind: "vehicle",
      attemptedFilename: doc.originalFilename,
      existingDocumentId: existing.id,
      userId: userId || null,
      documentId: doc.id
    });
    throw new ConflictException({
      statusCode: 409,
      message: `A certified warranty for ${existing.make || doc.make} ${existing.model || doc.model} ${yearLabel(existing.year, existing.yearTo)} already exists, and its model years overlap this one.`,
      duplicateOf: {
        documentId: existing.id,
        filename: existing.originalFilename,
        make: existing.make,
        model: existing.model,
        year: existing.year,
        yearTo: existing.yearTo ?? null,
        years: yearLabel(existing.year, existing.yearTo),
        status: DocumentRepository.CERTIFIED
      }
    });
  }

  /**
   * Standard = the certified warranty for this Make+Model+Year. With the duplicate
   * rule enforced (VIN ignored) a second one cannot be certified, so this is
   * "non_standard" only for legacy data that already holds two.
   */
  async determineWarrantyType(
    manager: EntityManager,
    doc: Pick<DocumentEntity, "id" | "make" | "model" | "year"> & { warrantyKind?: string }
  ): Promise<"standard" | "non_standard"> {
    if ((doc.warrantyKind || "regular") === "extended") return "non_standard";
    if (!doc.make) return "standard";
    const candidates = await this.findCertifiedSameVehicle(manager, doc);
    return candidates.length > 0 ? "non_standard" : "standard";
  }

  /**
   * Ask the ai-service to copy make/model/year/vin from Postgres into the Qdrant
   * payload of this document's chunks. Never fails the edit: a missing endpoint
   * (not deployed yet) or an error is only logged.
   */
  private async syncVehiclePayload(documentId: string): Promise<void> {
    const path = `/internal/sync-vehicle-payload/${documentId}`;
    try {
      const res = await aiFetch(path, { method: "POST" }, AI_TIMEOUT.SET_REPOSITORY);
      if (res.status === 404) {
        this.logger.warn(`sync-vehicle-payload returned 404 for ${documentId} (endpoint missing or no chunks)`);
      } else if (!res.ok) {
        this.logger.warn(`sync-vehicle-payload failed ${res.status} for ${documentId}: ${(await res.text()).slice(0, 200)}`);
      } else {
        this.logger.log(`sync-vehicle-payload ok for ${documentId}`);
      }
    } catch (err: any) {
      this.logger.warn(`sync-vehicle-payload unreachable for ${documentId}: ${err?.message ?? err}`);
    }
  }

  private async setQdrantRepository(documentId: string, repository: string): Promise<void> {
    // Calls the AI service so that every Qdrant chunk for this document
    // gets its `repository` payload flipped. Without this step, certified
    // documents would never become visible to chat search.
    const path = `/internal/set-repository/${documentId}`;
    this.logger.log(`Qdrant flip request -> ${aiServiceUrl(path)} repository=${repository}`);
    let response: Response;
    let text: string;
    try {
      response = await aiFetch(
        path,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ repository })
        },
        AI_TIMEOUT.SET_REPOSITORY
      );
      text = await response.text();
    } catch (err: any) {
      if (err instanceof GatewayTimeoutException || isTimeoutError(err)) {
        this.logger.error(`Qdrant flip timed out documentId=${documentId} repository=${repository}`);
        throw new GatewayTimeoutException(AI_TIMEOUT_MESSAGE);
      }
      this.logger.error(
        `Qdrant flip network error documentId=${documentId} repository=${repository} error=${err?.message ?? err}`
      );
      throw new Error(`Failed to reach AI service: ${err?.message ?? err}`);
    }

    if (response.status === 404) {
      // No chunks yet: Act 2 (which runs right after reading) has not written any.
      // Act 2 writes chunks with the current repository, so skipping here loses nothing.
      this.logger.log(`Qdrant flip skipped (no chunks yet) documentId=${documentId} repository=${repository}`);
      return;
    }
    if (!response.ok) {
      this.logger.error(
        `Qdrant flip failed documentId=${documentId} repository=${repository} status=${response.status} body=${text}`
      );
      throw new Error(`AI service returned ${response.status}: ${text}`);
    }
    this.logger.log(`Qdrant flip ok documentId=${documentId} repository=${repository} response=${text}`);
  }
}
