import { checkYearRange, coversYearSql, overlapsYearsSql, yearLabel, toYear } from "../../common/model-years";
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { createHash } from "crypto";
import { DataSource, Repository } from "typeorm";
import { v4 as uuidv4 } from "uuid";
import { AI_TIMEOUT, aiFetch, aiServiceUrl } from "../../common/ai/ai-service";
import { DocumentEntity } from "./entities/document.entity";
import { DocumentRepository, ProcessingStatus } from "./entities/document-status.enum";
import { UserRole } from "../../common/enums/user-role.enum";
import { normalizeMake, normalizeModel } from "../../common/vehicle-key";
import { DETECTED_VIN_SQL, isValidVin, LIVE_REPOSITORIES, LOOKS_EXTENDED_SQL, normalizeVin, vinsDiffer } from "../../common/warranty-kind";
import { VehiclesService } from "../vehicles/vehicles.service";

/** Who is asking. Drivers (role "user") only ever see documents they uploaded themselves. */
export type Viewer = { userId?: string; role?: string };
const isStaff = (v?: Viewer) => v?.role === UserRole.ADMIN || v?.role === UserRole.REVIEWER;

/** What a driver sees when processing failed; staff keep the raw text for diagnosis. */
export const FRIENDLY_PROCESSING_ERROR = "We could not read this file. Please upload a clear PDF.";

function forViewer<T extends { errorMessage?: string | null }>(doc: T, viewer?: Viewer): T {
  if (isStaff(viewer) || !doc.errorMessage) return doc;
  return { ...doc, errorMessage: FRIENDLY_PROCESSING_ERROR };
}
import { S3Service } from "./s3.service";
import { ListDocumentsDto } from "./dto/list-documents.dto";
import { LibraryQueryDto } from "./dto/library.dto";
import { SetWarrantyKindDto } from "./dto/warranty-kind.dto";

/** What the uploader told us about the warranty (all optional except the kind). */
export type UploadOptions = {
  warrantyKind: "regular" | "extended";
  assetType?: string | null;
  vehicleId?: string | null;
  make?: string | null;
  model?: string | null;
  year?: number | null;
  /** Last model year (a warranty for several model years). */
  yearTo?: number | null;
  vin?: string | null;
  purchaseDate?: string | null;
};

/** At most this many pinned library warranties per user. */
export const MAX_PINS = 10;

/**
 * Coverage term range of a warranty, from its extracted parts (shortest–longest months and miles),
 * plus when it was certified. Expects aliases d (documents) and r (reviews).
 */
const LIBRARY_TERM_SQL = `
  (SELECT MIN((cp->>'duration_months')::numeric) FROM jsonb_array_elements(
     CASE WHEN jsonb_typeof(d.master_schema_json->'coverage_components') = 'array'
          THEN d.master_schema_json->'coverage_components' ELSE '[]'::jsonb END) e,
     LATERAL (SELECT e->'coverage_period' AS cp) x
   WHERE (cp->>'duration_months') ~ '^[0-9]+(\\.[0-9]+)?$') AS term_min_months,
  (SELECT MAX((cp->>'duration_months')::numeric) FROM jsonb_array_elements(
     CASE WHEN jsonb_typeof(d.master_schema_json->'coverage_components') = 'array'
          THEN d.master_schema_json->'coverage_components' ELSE '[]'::jsonb END) e,
     LATERAL (SELECT e->'coverage_period' AS cp) x
   WHERE (cp->>'duration_months') ~ '^[0-9]+(\\.[0-9]+)?$') AS term_max_months,
  (SELECT MIN((cp->>'mileage_limit')::numeric) FROM jsonb_array_elements(
     CASE WHEN jsonb_typeof(d.master_schema_json->'coverage_components') = 'array'
          THEN d.master_schema_json->'coverage_components' ELSE '[]'::jsonb END) e,
     LATERAL (SELECT e->'coverage_period' AS cp) x
   WHERE (cp->>'mileage_limit') ~ '^[0-9]+(\\.[0-9]+)?$') AS term_min_miles,
  (SELECT MAX((cp->>'mileage_limit')::numeric) FROM jsonb_array_elements(
     CASE WHEN jsonb_typeof(d.master_schema_json->'coverage_components') = 'array'
          THEN d.master_schema_json->'coverage_components' ELSE '[]'::jsonb END) e,
     LATERAL (SELECT e->'coverage_period' AS cp) x
   WHERE (cp->>'mileage_limit') ~ '^[0-9]+(\\.[0-9]+)?$') AS term_max_miles,
  EXISTS (SELECT 1 FROM jsonb_array_elements(
     CASE WHEN jsonb_typeof(d.master_schema_json->'coverage_components') = 'array'
          THEN d.master_schema_json->'coverage_components' ELSE '[]'::jsonb END) e
   WHERE e->'coverage_period'->>'mileage_unit' = 'unlimited') AS term_unlimited_miles,
  r.admin_approved_at AS certified_at`;

const numOrNull = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/** `term` on a library row: null when the extraction found no time or mileage limits. */
function libraryTerm(r: Record<string, any>) {
  const t = {
    minMonths: numOrNull(r.term_min_months),
    maxMonths: numOrNull(r.term_max_months),
    minMiles: numOrNull(r.term_min_miles),
    maxMiles: numOrNull(r.term_max_miles)
  };
  if (Object.values(t).every((v) => v === null) && !r.term_unlimited_miles) return null;
  // Some parts have no mileage limit at all ("unlimited miles").
  return { ...t, unlimitedMiles: !!r.term_unlimited_miles };
}

type ArchiveInfo = {
  archivedAt: string | null;
  archivedBy: string | null;
  archiveReason: string | null;
  restoredAt: string | null;
  restoredBy: string | null;
};

type ReviewInfo = {
  status: string | null;
  rejectionReason: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  certifiedBy: string | null;
  certifiedAt: string | null;
  rejectedBy: string | null;
  rejectedAt: string | null;
};

/**
 * Review state, reviewer/admin names and times, and how many defects used the document
 * (as the chosen warranty or as one of the warranties checked for a vehicle). Alias d = documents.
 */
const REVIEW_INFO_SQL = `
  (SELECT jsonb_build_object(
            'status', r.final_status::text,
            'rejectionReason', r.rejection_reason,
            'reviewedBy', ru.name, 'reviewedAt', to_char(r.reviewer_approved_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'certifiedBy', au.name, 'certifiedAt', to_char(r.admin_approved_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'rejectedBy', xu.name,
            'rejectedAt', CASE WHEN r.final_status = 'rejected'
                               THEN to_char(r.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END)
     FROM reviews r
     LEFT JOIN users ru ON ru.id = r.reviewer_id
     LEFT JOIN users au ON au.id = r.admin_id
     LEFT JOIN users xu ON xu.id = r.rejected_by
    WHERE r.document_id = d.id LIMIT 1) AS review_info,
  (SELECT COUNT(*)::int FROM defects f
    WHERE f.document_id = d.id
       OR f.context_json->'checked_warranties' @> jsonb_build_array(jsonb_build_object('documentId', d.id::text))
  ) AS used_in_defects,
  (SELECT u.name FROM users u WHERE u.id = d.uploaded_by) AS uploader_name,
  jsonb_build_object(
    'archivedAt', COALESCE(d.metadata_json->'archive'->>'at', d.metadata_json->'lastArchive'->>'at'),
    'archivedBy', (SELECT u.name FROM users u
                    WHERE u.id::text = COALESCE(d.metadata_json->'archive'->>'by', d.metadata_json->'lastArchive'->>'by')),
    'archiveReason', COALESCE(d.metadata_json->'archive'->>'reason', d.metadata_json->'lastArchive'->>'reason'),
    'restoredAt', d.metadata_json->'lastArchive'->>'restoredAt',
    'restoredBy', (SELECT u.name FROM users u WHERE u.id::text = d.metadata_json->'lastArchive'->>'restoredBy')
  ) AS archive_info`;

/**
 * Extended warranties are private and never reviewed: staff do not see someone else's
 * (only a failed one appears in the staff list, without its VIN or file name).
 */
export function hiddenFromStaff(
  doc: { warrantyKind?: string | null; uploadedBy?: string | null },
  viewer?: { userId?: string; role?: string }
) {
  const staff = viewer?.role === "admin" || viewer?.role === "reviewer";
  return staff && doc.warrantyKind === "extended" && doc.uploadedBy !== viewer?.userId;
}

/** A certified Regular warranty: shared with every driver (library, PDF, defects). */
export function isLibraryDocument(doc: { currentRepository?: string; warrantyKind?: string }) {
  return doc.currentRepository === DocumentRepository.CERTIFIED && (doc.warrantyKind || "regular") === "regular";
}

/** Light fields another driver may see of a library warranty (no file name, uploader or VIN). */
function libraryView(doc: DocumentEntity) {
  return {
    id: doc.id,
    documentId: doc.id,
    make: doc.make ?? null,
    model: doc.model ?? null,
    year: doc.year ?? null,
    yearTo: doc.yearTo ?? null,
    years: yearLabel(doc.year, doc.yearTo),
    country: doc.country ?? null,
    assetType: doc.assetType ?? null,
    warrantyKind: doc.warrantyKind,
    documentType: doc.documentType ?? null,
    currentRepository: doc.currentRepository,
    processingStatus: doc.processingStatus,
    yours: false
  };
}

@Injectable()
export class DocumentsService {
  private readonly logger = new Logger(DocumentsService.name);

  constructor(
    @InjectRepository(DocumentEntity)
    private readonly documentsRepository: Repository<DocumentEntity>,
    private readonly s3Service: S3Service,
    private readonly dataSource: DataSource,
    private readonly vehiclesService: VehiclesService
  ) {}

  /** Records a blocked duplicate for the review analytics. Never throws. */
  async recordDuplicateEvent(event: {
    kind: "file_hash" | "vehicle";
    attemptedFilename?: string | null;
    existingDocumentId?: string | null;
    userId?: string | null;
    documentId?: string | null;
  }): Promise<void> {
    try {
      await this.dataSource.query(
        // A reviewer retrying the same refused approval must not inflate the
        // "duplicates blocked" count: one row per (document, existing) pair.
        `INSERT INTO duplicate_events (kind, attempted_filename, existing_document_id, user_id, document_id)
         SELECT $1::text, $2::text, $3::uuid, $4::uuid, $5::uuid
          WHERE $5::uuid IS NULL OR NOT EXISTS (
            SELECT 1 FROM duplicate_events
             WHERE document_id = $5::uuid AND existing_document_id IS NOT DISTINCT FROM $3::uuid AND kind = $1::text)`,
        [
          event.kind,
          event.attemptedFilename ?? null,
          event.existingDocumentId ?? null,
          event.userId ?? null,
          event.documentId ?? null
        ]
      );
    } catch (err: any) {
      this.logger.error(`recordDuplicateEvent failed kind=${event.kind}: ${err?.message ?? err}`);
    }
  }

  /**
   * Ask the ai-service to open the PDF (POST /internal/inspect-pdf, multipart
   * field "file"; returns {ok, pages, encrypted, reason}). A refusal becomes a
   * 400 with the service's reason. If the endpoint is missing or unreachable the
   * upload carries on as before (only the %PDF- header check), and that is logged.
   */
  private async inspectPdf(file: Express.Multer.File): Promise<void> {
    const boundary = `----fixyee${uuidv4().replace(/-/g, "")}`;
    const safeName = (file.originalname || "upload.pdf").replace(/["\r\n]/g, "_");
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
        `Content-Type: application/pdf\r\n\r\n`,
      "utf8"
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
    let res: Response;
    try {
      res = await aiFetch(
        "/internal/inspect-pdf",
        {
          method: "POST",
          headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
          body: Buffer.concat([head, file.buffer, tail])
        },
        AI_TIMEOUT.INSPECT
      );
    } catch (err: any) {
      this.logger.warn(`inspect-pdf unreachable, accepting upload unchecked: ${err?.message ?? err}`);
      return;
    }
    const text = await res.text().catch(() => "");
    if (!res.ok) {
      this.logger.warn(`inspect-pdf returned ${res.status}, accepting upload unchecked: ${text.slice(0, 200)}`);
      return;
    }
    let verdict: { ok?: boolean; pages?: number; encrypted?: boolean; reason?: string } = {};
    try {
      verdict = JSON.parse(text);
    } catch {
      this.logger.warn(`inspect-pdf returned non-JSON, accepting upload unchecked`);
      return;
    }
    if (verdict.ok === false) {
      const reason =
        (typeof verdict.reason === "string" && verdict.reason.trim().slice(0, 300)) ||
        (verdict.encrypted ? "This PDF is password-protected." : "This file is not a readable PDF.");
      this.logger.warn(`inspect-pdf refused upload filename="${file.originalname}" reason="${reason}"`);
      throw new BadRequestException(reason);
    }
  }

  /** 409 body for a refused upload. `existing` only carries what this caller may see. */
  private uploadConflict(
    code: "already_on_platform" | "already_uploaded_by_you" | "already_rejected",
    message: string,
    existing?: Record<string, any> | null
  ) {
    return new ConflictException({
      statusCode: 409,
      code,
      message,
      existing: existing ?? null,
      // Older clients read duplicateOf.
      duplicateOf: existing
        ? { documentId: existing.documentId ?? null, filename: existing.filename ?? null, make: existing.make ?? null,
            model: existing.model ?? null, year: existing.year ?? null, status: existing.status ?? null }
        : null
    });
  }

  /**
   * The certified Regular warranty for this make+model whose model years overlap
   * year..yearTo (a single year when yearTo is empty), if the library has one.
   */
  async findLibraryMatch(make?: string | null, model?: string | null, year?: number | null, yearTo?: number | null) {
    const mk = normalizeMake(make);
    const md = normalizeModel(model);
    if (!mk || !md || year === null || year === undefined) return null;
    const rows: Array<Record<string, any>> = await this.dataSource.query(
      `SELECT d.id, d.make, d.model, d.year, d.year_to, d.asset_type, d.processing_status::text AS status
         FROM documents d
        WHERE d.current_repository = 'certified' AND d.warranty_kind = 'regular'
          AND ${overlapsYearsSql("d", "$1", "$2")}
        ORDER BY d.uploaded_at ASC`,
      [year, yearTo ?? year]
    );
    const hit = rows.find((r) => normalizeMake(r.make) === mk && normalizeModel(r.model) === md);
    return hit
      ? { documentId: hit.id, make: hit.make, model: hit.model, year: toYear(hit.year), yearTo: toYear(hit.year_to),
          years: yearLabel(hit.year, hit.year_to), assetType: hit.asset_type,
          warrantyKind: "regular", status: "certified", usable: hit.status === ProcessingStatus.PROCESSING_COMPLETE }
      : null;
  }

  async uploadDocument(
    file: Express.Multer.File,
    userId: string,
    documentType?: string,
    role?: string,
    options: UploadOptions = { warrantyKind: "regular" }
  ) {
    const opts: UploadOptions = { ...options };
    const warnings: string[] = [];

    // A saved vehicle fills whatever the form left out.
    let vehicleId: string | null = null;
    if (opts.vehicleId) {
      const v = await this.vehiclesService.getOwned(opts.vehicleId, userId);
      vehicleId = v.id;
      opts.assetType = opts.assetType ?? v.assetType;
      opts.make = opts.make ?? v.make;
      opts.model = opts.model ?? v.model;
      opts.year = opts.year ?? v.year ?? null;
      opts.vin = opts.vin ?? v.vin ?? null;
      opts.purchaseDate = opts.purchaseDate ?? (opts.warrantyKind === "extended" ? null : v.purchaseDate ?? null);
    }
    if (opts.vin) {
      const vin = normalizeVin(opts.vin);
      if (!vin || !isValidVin(vin)) {
        throw new BadRequestException("The VIN / serial number must be 4 to 32 letters or digits.");
      }
      opts.vin = vin;
    }
    if (opts.warrantyKind === "extended" && !opts.vin) {
      // Allowed (it stays private to the uploader), but it can't be tied to one truck.
      warnings.push("no_vin");
    }

    // A range of model years only makes sense for the maker's (Regular) warranty.
    opts.yearTo = opts.warrantyKind === "regular" ? checkYearRange(opts.year, opts.yearTo) : null;

    // Regular warranty already in the library for these model years: point to it.
    if (opts.warrantyKind === "regular") {
      const match = await this.findLibraryMatch(opts.make, opts.model, opts.year, opts.yearTo);
      if (match) {
        await this.recordDuplicateEvent({
          kind: "vehicle",
          attemptedFilename: file.originalname,
          existingDocumentId: match.documentId,
          userId: userId || null
        });
        throw this.uploadConflict(
          "already_on_platform",
          `The warranty for ${match.make} ${match.model} ${match.years} is already on the platform. You can open it and use it for your defects. If this is an extended warranty or service plan bought for one truck, upload it as Extended instead.`,
          match
        );
      }
    }

    await this.inspectPdf(file);

    // Exact re-upload check by file content. Filenames are NOT compared:
    // different warranties are often named alike ("warranty.pdf"). The check and
    // the insert run under an advisory lock on the hash, so two simultaneous
    // uploads of the same bytes cannot both get through.
    const fileSha256 = createHash("sha256").update(file.buffer).digest("hex");
    const documentId = uuidv4();
    const s3Key = `private-session/${documentId}/original.pdf`;
    const declared =
      opts.make || opts.model || opts.year
        ? { declared_vehicle: { make: opts.make ?? null, model: opts.model ?? null, year: opts.year ?? null, yearTo: opts.yearTo ?? null } }
        : {};

    const refusal = await this.dataSource.transaction(async (manager) => {
      await manager.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`sha256:${fileSha256}`]);
      const same: Array<Record<string, any>> = await manager.query(
        `SELECT id, original_filename, make, model, year, asset_type, warranty_kind,
                current_repository::text AS repository, uploaded_by
           FROM documents
          WHERE file_sha256 = $1
            AND (current_repository <> 'archived' OR archived_from::text = 'rejected')
          ORDER BY uploaded_at DESC`,
        [fileSha256]
      );
      // A rejected file that staff later deleted (archived) is still a rejected file:
      // it must not come back through a fresh upload.
      for (const d of same) {
        if (d.repository === DocumentRepository.ARCHIVED) d.repository = DocumentRepository.REJECTED;
      }
      const staff = isStaff({ role });
      const mine = same.find((d) => d.uploaded_by === userId && d.repository !== DocumentRepository.REJECTED);
      if (mine) {
        return this.uploadConflict("already_uploaded_by_you", "You already uploaded this file. You'll find it in My Warranties.", {
          documentId: mine.id, filename: mine.original_filename, make: mine.make, model: mine.model, year: mine.year,
          assetType: mine.asset_type, warrantyKind: mine.warranty_kind, status: mine.repository
        });
      }
      const rejected = same.find((d) => d.repository === DocumentRepository.REJECTED);
      if (rejected) {
        return this.uploadConflict(
          "already_rejected",
          "Our team has already checked this file and it isn't accepted as a warranty, so it can't be uploaded. If you think this is a mistake, please contact support.",
          staff ? { documentId: rejected.id, filename: rejected.original_filename, status: rejected.repository } : null
        );
      }
      // Only a SHARED copy (certified Regular) blocks another driver. Someone else's
      // upload that is still in review, or their private Extended one, does not: this
      // driver may upload their own copy and use it at once (review catches duplicates).
      const shared = same.find((d) => d.warranty_kind === "regular" && d.repository === DocumentRepository.CERTIFIED);
      if (shared) {
        return this.uploadConflict(
          "already_on_platform",
          "This warranty is already on the platform. You can open it and use it for your defects. If this is an extended warranty or service plan bought for one truck, upload it as Extended instead.",
          {
            documentId: shared.id,
            filename: staff ? shared.original_filename : null,
            make: shared.make, model: shared.model, year: shared.year, assetType: shared.asset_type,
            warrantyKind: "regular", status: "certified"
          }
        );
      }
      await manager.getRepository(DocumentEntity).insert({
        id: documentId,
        originalFilename: file.originalname,
        s3Path: s3Key,
        currentRepository: DocumentRepository.PENDING_REVIEW,
        processingStatus: ProcessingStatus.UPLOADED,
        uploadedBy: userId,
        fileSha256,
        warrantyKind: opts.warrantyKind,
        assetType: opts.assetType ?? null,
        ownerVin: opts.vin ?? null,
        ownerPurchaseDate: opts.purchaseDate ?? null,
        vehicleId,
        metadataJson: declared,
        make: opts.make ?? undefined,
        model: opts.model ?? undefined,
        year: opts.year ?? undefined,
        yearTo: opts.yearTo ?? null
      });
      return null;
    });

    if (refusal) {
      const body = refusal.getResponse() as Record<string, any>;
      this.logger.warn(`uploadDocument refused code=${body.code} sha256=${fileSha256} userId=${userId}`);
      if (body.code === "already_on_platform") {
        await this.recordDuplicateEvent({
          kind: "file_hash",
          attemptedFilename: file.originalname,
          existingDocumentId: body.existing?.documentId ?? null,
          userId: userId || null
        });
      }
      throw refusal;
    }

    this.logger.log(
      `uploadDocument start documentId=${documentId} userId=${userId} kind=${opts.warrantyKind} filename="${file.originalname}" sizeBytes=${file.size} mime=${file.mimetype}`
    );
    try {
      await this.s3Service.uploadFile(s3Key, file.buffer, file.mimetype);
    } catch (err) {
      // Do not leave a row (which would also block a retry as a "duplicate") without its file.
      await this.documentsRepository.delete({ id: documentId }).catch(() => undefined);
      throw err;
    }
    this.logger.log(`uploadDocument s3 put done documentId=${documentId}`);

    // Save the vehicle to "My Vehicles" so the driver never types it again.
    if (!vehicleId) {
      try {
        const v = await this.vehiclesService.findOrCreateForUpload(userId, {
          assetType: opts.assetType, make: opts.make, model: opts.model, year: opts.year,
          vin: opts.vin, purchaseDate: opts.purchaseDate
        });
        if (v) {
          vehicleId = v.id;
          await this.documentsRepository.update(documentId, { vehicleId });
        }
      } catch (err: any) {
        this.logger.warn(`uploadDocument could not save the vehicle for ${documentId}: ${err?.message ?? err}`);
      }
    }

    if (!process.env.AI_SERVICE_URL) {
      this.logger.error(
        `AI_SERVICE_URL is not set; using default ${aiServiceUrl()}. Set it so Act 1 parsing reaches the AI service.`
      );
    }
    const parsePath = `/internal/parse/${documentId}`;
    this.logger.log(`uploadDocument triggering Act 1 parse -> ${aiServiceUrl(parsePath)}`);
    aiFetch(parsePath, { method: "POST" }, AI_TIMEOUT.TRIGGER)
      .then((res) => {
        if (!res.ok) {
          this.logger.warn(`Act 1 trigger returned ${res.status} for ${documentId}`);
        } else {
          this.logger.log(`Act 1 trigger accepted for ${documentId}`);
        }
      })
      .catch((err) =>
        this.logger.error(`Act 1 trigger failed for ${documentId}: ${err?.message ?? err}`)
      );

    return {
      documentId,
      filename: file.originalname,
      status: ProcessingStatus.UPLOADED,
      warrantyKind: opts.warrantyKind,
      vehicleId,
      warnings,
      message:
        opts.warrantyKind === "extended"
          ? "Uploaded. You can use it for your defects as soon as it has been read (about 1 to 3 minutes). It stays private to you."
          : "Uploaded. You can use it for your defects as soon as it has been read (about 1 to 3 minutes). Our team will also review it."
    };
  }

  async listDocuments(filters: ListDocumentsDto, viewer?: Viewer) {
    // This function lists documents with optional status/repository filters.
    const page = filters.page || 1;
    const limit = filters.limit || 20;
    const query = this.documentsRepository.createQueryBuilder("documents");
    if (!isStaff(viewer)) {
      // The shared warranty library powers defect answers, but a driver's Documents
      // section shows only their own uploads.
      query.andWhere("documents.uploaded_by = :me", { me: viewer?.userId ?? "" });
    } else {
      // Staff never see other people's Extended warranties, except a failed one (support).
      query.andWhere(
        "(documents.warranty_kind <> 'extended' OR documents.uploaded_by = :staffMe OR documents.processing_status = 'failed')",
        { staffMe: viewer?.userId ?? null }
      );
    }
    if (filters.repository) {
      query.andWhere("documents.current_repository = :repo", { repo: filters.repository });
    } else {
      // Archived ("deleted") documents only show when asked for explicitly.
      query.andWhere("documents.current_repository <> :archived", { archived: DocumentRepository.ARCHIVED });
    }
    if (filters.status) {
      query.andWhere("documents.processing_status = :status", { status: filters.status });
    }
    if (filters.warrantyKind) {
      query.andWhere("documents.warranty_kind = :kind", { kind: filters.warrantyKind });
    }
    if (filters.assetType) {
      query.andWhere("documents.asset_type = :asset", { asset: filters.assetType });
    }
    // Lists never send the large extracted JSON (schema, document tree): that was
    // ~20 KB per row. The coverage count the list shows is computed in SQL instead.
    const heavy = new Set(["masterSchemaJson", "documentTreeJson", "documentSectionsJson", "sectionExtractsJson", "aiSummaryText"]);
    const light = this.documentsRepository.metadata.columns
      .map((c) => c.propertyName)
      .filter((name) => !heavy.has(name))
      .map((name) => `documents.${name}`);
    query.select(light);
    query.orderBy("documents.uploaded_at", "DESC").skip((page - 1) * limit).take(limit);
    const [data, total] = await query.getManyAndCount();
    const counts: Array<{ id: string; n: number; vin: string | null; review_info: ReviewInfo | null; used_in_defects: number;
                          uploader_name: string | null; archive_info: ArchiveInfo | null; looks_extended: boolean }> = data.length
      ? await this.dataSource.query(
          `SELECT d.id, CASE WHEN jsonb_typeof(d.master_schema_json->'coverage_components') = 'array'
                     THEN jsonb_array_length(d.master_schema_json->'coverage_components') ELSE 0 END AS n,
                  ${DETECTED_VIN_SQL} AS vin,
                  ${LOOKS_EXTENDED_SQL} AS looks_extended,
                  ${REVIEW_INFO_SQL}
             FROM documents d WHERE d.id = ANY($1::uuid[])`,
          [data.map((d) => d.id)]
        )
      : [];
    const byId = new Map(counts.map((c) => [c.id, c]));
    const enriched = data.map((row) => {
      const extra = byId.get(row.id);
      // A failed Extended in the staff list (support only): an allow-list, nothing about the owner,
      // the vehicle or the file.
      if (hiddenFromStaff(row, viewer)) {
        return {
          id: row.id,
          documentId: row.id,
          warrantyKind: row.warrantyKind,
          processingStatus: row.processingStatus,
          currentRepository: row.currentRepository,
          errorMessage: row.errorMessage ?? null,
          uploadedAt: row.uploadedAt,
          reviewStatus: "private",
          usable: false,
          yours: false
        };
      }
      const doc = row;
      const vin = extra?.vin ?? null;
      return {
        ...forViewer(doc, viewer),
        documentId: doc.id, // same value as id; the newer endpoints all use documentId
        coverageCount: Number(extra?.n ?? 0),
        ...this.uploaderFlags(doc, vin, extra?.review_info ?? null, viewer, extra?.used_in_defects,
                              { uploaderName: extra?.uploader_name ?? null, archive: extra?.archive_info ?? null },
                              !!extra?.looks_extended)
      };
    });
    return { data: enriched, total, page, limit };
  }

  async getDocument(id: string) {
    // This function returns one document or throws 404.
    const document = await this.documentsRepository.findOne({ where: { id } });
    if (!document) {
      throw new NotFoundException("Document not found");
    }
    const meta = (document.metadataJson as Record<string, any>) || {};
    (document as any).assetPurchaseDate = meta.purchase_date ?? null;
    (document as any).assetCurrentMileage = meta.current_mileage ?? null;
    return document;
  }

  /** PDF bytes for the in-app viewer (same auth as the API; no bucket CORS needed). */
  /** 404 (not 403) for a driver asking about someone else's document: do not reveal it exists. */
  async getDocumentFor(id: string, viewer?: Viewer) {
    const document = await this.getDocument(id);
    if (hiddenFromStaff(document, viewer)) throw new NotFoundException("Document not found");
    if (isStaff(viewer) || document.uploadedBy === viewer?.userId) {
      const [extra] = await this.dataSource.query(
        `SELECT ${DETECTED_VIN_SQL} AS vin,
                ${LOOKS_EXTENDED_SQL} AS looks_extended,
                ${REVIEW_INFO_SQL}
           FROM documents d WHERE d.id = $1`,
        [id]
      );
      return {
        ...forViewer(document, viewer),
        documentId: document.id, // same value as id
        ...this.uploaderFlags(document, extra?.vin ?? null, extra?.review_info ?? null, viewer, extra?.used_in_defects,
                              { uploaderName: extra?.uploader_name ?? null, archive: extra?.archive_info ?? null },
                              !!extra?.looks_extended)
      };
    }
    // Shared (certified Regular) warranties are open to every driver, without uploader details.
    if (isLibraryDocument(document)) return libraryView(document);
    throw new NotFoundException("Document not found");
  }

  /** Uploader or staff only (pipeline events, the "is this Extended?" answer). */
  async getOwnDocumentFor(id: string, viewer?: Viewer) {
    const document = await this.getDocument(id);
    if (hiddenFromStaff(document, viewer) || (!isStaff(viewer) && document.uploadedBy !== viewer?.userId)) {
      throw new NotFoundException("Document not found");
    }
    return document;
  }

  /** Status words and flags the uploader's screens need. */
  private uploaderFlags(
    doc: DocumentEntity,
    detectedVin: string | null,
    info: ReviewInfo | null,
    viewer?: Viewer,
    usedInDefects?: number,
    staffExtra?: { uploaderName: string | null; archive: ArchiveInfo | null },
    looksExtended = false
  ) {
    const review = info?.status ?? null;
    const years = yearLabel(doc.year, doc.yearTo);
    const live = (LIVE_REPOSITORIES as readonly string[]).includes(doc.currentRepository);
    const extended = doc.warrantyKind === "extended";
    const reviewStatus =
      extended && live && doc.currentRepository !== DocumentRepository.CERTIFIED
        ? "private" // Extended warranties are never reviewed: private to the owner, usable once read.
        : doc.currentRepository === DocumentRepository.CERTIFIED
        ? "certified"
        : doc.currentRepository === DocumentRepository.REJECTED
          ? "rejected"
          : doc.currentRepository === DocumentRepository.ARCHIVED
            ? "archived"
            : review === "reviewer_approved"
              ? "reviewer_approved"
              : "in_review";
    return {
      years,
      usable: live && doc.processingStatus === ProcessingStatus.PROCESSING_COMPLETE,
      reviewStatus,
      vinDetected: !!detectedVin,
      vin: doc.ownerVin ?? null,
      // The VIN written in the PDF is not the one the uploader gave (wrong plan or wrong truck).
      // Such an Extended plan is not used for that truck's defects.
      vinMismatch: vinsDiffer(detectedVin, doc.ownerVin),
      purchaseDate: doc.ownerPurchaseDate ?? null,
      // The AI read this Regular upload as an Extended plan / service contract.
      looksExtended: (doc.warrantyKind || "regular") === "regular" && looksExtended,
      // "Is this an Extended warranty?" when the warranty contains a VIN or reads like an Extended
      // plan (until answered or certified).
      needsKindConfirmation:
        (doc.warrantyKind || "regular") === "regular" &&
        (!!detectedVin || looksExtended) &&
        !doc.kindConfirmed &&
        live &&
        doc.currentRepository !== DocumentRepository.CERTIFIED,
      // The reviewer's reason, shown to the uploader on a rejected upload.
      rejectionReason: reviewStatus === "rejected" ? info?.rejectionReason ?? null : null,
      // Who did what and when, and how many defects used it: staff only.
      ...(isStaff(viewer)
        ? {
            history: {
              uploadedAt: doc.uploadedAt ?? null,
              reviewedBy: info?.reviewedBy ?? null,
              reviewedAt: info?.reviewedAt ?? null,
              certifiedBy: info?.certifiedBy ?? null,
              certifiedAt: info?.certifiedAt ?? null,
              rejectedBy: info?.rejectedBy ?? null,
              rejectedAt: info?.rejectedAt ?? null,
              // Delete (archive) and restore: who and when (the latest of each).
              archivedBy: staffExtra?.archive?.archivedBy ?? null,
              archivedAt: staffExtra?.archive?.archivedAt ?? null,
              archiveReason: staffExtra?.archive?.archiveReason ?? null,
              restoredBy: staffExtra?.archive?.restoredBy ?? null,
              restoredAt: staffExtra?.archive?.restoredAt ?? null,
              // The review checklist the reviewer ticked ({ makeModelYear, warrantyKind, readable, notDuplicate, at }).
              reviewChecklist: ((doc.metadataJson as any)?.reviewChecklist as Record<string, unknown>) ?? null
            },
            uploaderName: staffExtra?.uploaderName ?? null,
            usedInDefects: Number(usedInDefects ?? 0)
          }
        : {}),
      yours: !!viewer?.userId && doc.uploadedBy === viewer.userId
    };
  }

  /**
   * A driver may open a PDF they uploaded, or the warranty actually CITED in one of
   * their own defects (the "View in PDF" evidence panel): the defect has a verdict
   * and at least one of its answers quotes a clause from this document. A defect
   * with no clause found does not unlock the PDF.
   */
  async assertCanOpenFile(id: string, viewer?: Viewer) {
    const document = await this.getDocument(id);
    if (hiddenFromStaff(document, viewer)) throw new NotFoundException("Document not found");
    if (isStaff(viewer) || document.uploadedBy === viewer?.userId) return document;
    if (isLibraryDocument(document)) return document;
    const rows = await this.dataSource.query(
      `SELECT 1
         FROM defects d
        WHERE d.document_id = $1
          AND d.created_by = $2
          AND d.primary_decision IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM defect_messages m
             WHERE m.defect_id = d.id
               AND m.role = 'assistant'
               AND jsonb_typeof(m.evidence_json->'clause_results') = 'array'
               AND jsonb_array_length(m.evidence_json->'clause_results') > 0)
        LIMIT 1`,
      [id, viewer?.userId ?? null]
    );
    if (!rows.length) throw new NotFoundException("Document not found");
    return document;
  }

  async getPdfFile(id: string, viewer?: Viewer): Promise<{ buffer: Buffer; filename: string }> {
    const document = await this.assertCanOpenFile(id, viewer);
    const buffer = await this.s3Service.getObjectBuffer(document.s3Path);
    const own = isStaff(viewer) || document.uploadedBy === viewer?.userId;
    // Other drivers opening a shared warranty never see the uploader's file name.
    const neutral = `warranty ${[document.make, document.model, document.year].filter(Boolean).join(" ")}`.trim() + ".pdf";
    return { buffer, filename: own ? document.originalFilename || "warranty.pdf" : neutral };
  }

  async getPdfSignedUrl(id: string, viewer?: Viewer) {
    // This function returns a secure temporary URL for document PDF.
    const document = await this.assertCanOpenFile(id, viewer);
    const url = await this.s3Service.getSignedUrl(document.s3Path, 300);
    return { url, expiresInSeconds: 300 };
  }

  /** Warranty Library: certified, indexed Regular warranties. Open to every role. */
  async getLibrary(filters: LibraryQueryDto, viewer?: Viewer) {
    const page = filters.page || 1;
    const limit = filters.limit || 20;
    // Filter parameters first ($1..$k), shared by the count query; then user, limit, offset.
    const params: unknown[] = [];
    const where = [
      "d.current_repository = 'certified'",
      "d.warranty_kind = 'regular'",
      "d.processing_status = 'processing_complete'"
    ];
    const q = (filters.q ?? "").trim();
    if (/[\u0000-\u001f\u007f]/.test(q)) throw new BadRequestException("Search text must be plain text.");
    if (q) {
      params.push(`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      const i = params.length;
      const conds = [`d.make ILIKE $${i} OR d.model ILIKE $${i} OR CAST(d.year AS text) ILIKE $${i}
                   OR CONCAT_WS(' ', d.make, d.model, CAST(d.year AS text)) ILIKE $${i}`];
      // A model year in the search ("RX500 2021") also finds a warranty for 2019-2023.
      const ym = q.match(/(?:^|\s)((?:19|20)\d{2})(?=\s|$)/);
      if (ym) {
        const at = ym.index ?? 0;
        const rest = (q.slice(0, at) + " " + q.slice(at + ym[0].length)).trim();
        params.push(Number(ym[1]));
        const yp = params.length;
        if (rest) {
          params.push(`%${rest.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
          const rp = params.length;
          conds.push(`${coversYearSql("d", `$${yp}`)} AND (d.make ILIKE $${rp} OR d.model ILIKE $${rp}
                      OR CONCAT_WS(' ', d.make, d.model) ILIKE $${rp})`);
        } else {
          conds.push(coversYearSql("d", `$${yp}`));
        }
      }
      where.push(`(${conds.map((c) => `(${c})`).join(" OR ")})`);
    }
    if (filters.assetType) {
      params.push(filters.assetType);
      where.push(`d.asset_type = $${params.length}`);
    }
    const whereSql = where.join(" AND ");
    const [{ total }] = await this.dataSource.query(`SELECT COUNT(*)::int AS total FROM documents d WHERE ${whereSql}`, params);
    params.push(viewer?.userId ?? null, limit, (page - 1) * limit);
    const userParam = params.length - 2;
    const rows: Array<Record<string, any>> = await this.dataSource.query(
      `SELECT d.id, d.make, d.model, d.year, d.year_to, d.asset_type, d.country, d.uploaded_at, d.original_filename,
              u.name AS uploader_name,
              CASE WHEN jsonb_typeof(d.master_schema_json->'coverage_components') = 'array'
                   THEN jsonb_array_length(d.master_schema_json->'coverage_components') ELSE 0 END AS coverage_count,
              ${LIBRARY_TERM_SQL},
              EXISTS (SELECT 1 FROM warranty_pins p WHERE p.document_id = d.id AND p.user_id = $${userParam}::uuid) AS pinned
         FROM documents d LEFT JOIN users u ON u.id = d.uploaded_by
         LEFT JOIN reviews r ON r.document_id = d.id
        WHERE ${whereSql}
        ORDER BY LOWER(d.make), LOWER(d.model), d.year
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return { data: rows.map((r) => this.libraryRow(r, viewer)), total, page, limit };
  }

  private libraryRow(r: Record<string, any>, viewer?: Viewer) {
    return {
      documentId: r.id,
      make: r.make,
      model: r.model,
      year: r.year === null || r.year === undefined ? null : Number(r.year),
      yearTo: toYear(r.year_to),
      years: yearLabel(r.year, r.year_to),
      assetType: r.asset_type ?? null,
      country: r.country ?? null,
      coverageCount: Number(r.coverage_count ?? 0),
      term: libraryTerm(r),
      certifiedAt: r.certified_at ?? null,
      pinned: !!r.pinned,
      ...(isStaff(viewer) ? { uploadedBy: r.uploader_name ?? null, filename: r.original_filename } : {})
    };
  }

  async listPins(viewer?: Viewer) {
    const rows: Array<Record<string, any>> = await this.dataSource.query(
      `SELECT d.id, d.make, d.model, d.year, d.year_to, d.asset_type, d.country, d.original_filename, u.name AS uploader_name,
              CASE WHEN jsonb_typeof(d.master_schema_json->'coverage_components') = 'array'
                   THEN jsonb_array_length(d.master_schema_json->'coverage_components') ELSE 0 END AS coverage_count,
              ${LIBRARY_TERM_SQL},
              TRUE AS pinned
         FROM warranty_pins p
         JOIN documents d ON d.id = p.document_id
         LEFT JOIN users u ON u.id = d.uploaded_by
         LEFT JOIN reviews r ON r.document_id = d.id
        WHERE p.user_id = $1
          AND d.current_repository = 'certified' AND d.warranty_kind = 'regular'
        ORDER BY p.created_at DESC`,
      [viewer?.userId ?? null]
    );
    return rows.map((r) => this.libraryRow(r, viewer));
  }

  /** Pin a library warranty (at most MAX_PINS per user). */
  async pin(documentId: string, viewer?: Viewer) {
    const userId = viewer?.userId;
    const doc = await this.getDocument(documentId);
    if (!isLibraryDocument(doc)) {
      throw new NotFoundException("Only warranties in the Warranty Library can be pinned.");
    }
    return this.dataSource.transaction(async (manager) => {
      await manager.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`pins:${userId}`]);
      const [{ n }] = await manager.query(
        `SELECT COUNT(*)::int AS n FROM warranty_pins p JOIN documents d ON d.id = p.document_id
          WHERE p.user_id = $1 AND d.current_repository = 'certified' AND d.warranty_kind = 'regular'`,
        [userId]
      );
      const [{ already }] = await manager.query(
        `SELECT EXISTS (SELECT 1 FROM warranty_pins WHERE user_id = $1 AND document_id = $2) AS already`,
        [userId, documentId]
      );
      if (!already && n >= MAX_PINS) {
        throw new BadRequestException(`You can pin at most ${MAX_PINS} warranties. Unpin one first.`);
      }
      await manager.query(
        `INSERT INTO warranty_pins (user_id, document_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [userId, documentId]
      );
      return { documentId, pinned: true };
    });
  }

  async unpin(documentId: string, viewer?: Viewer) {
    await this.dataSource.query(`DELETE FROM warranty_pins WHERE user_id = $1 AND document_id = $2`, [
      viewer?.userId,
      documentId
    ]);
    return { documentId, pinned: false };
  }

  /**
   * The uploader's (or staff's) answer to "We found a VIN. Is this an Extended warranty?".
   * Not for certified warranties: a shared warranty changes kind only by archive + re-upload.
   */
  async setWarrantyKind(id: string, dto: SetWarrantyKindDto, viewer?: Viewer) {
    await this.getOwnDocumentFor(id, viewer); // 404 for anyone but the uploader or staff
    let vin: string | null | undefined;
    if (dto.vin !== undefined) {
      vin = normalizeVin(dto.vin);
      if (vin && !isValidVin(vin)) {
        throw new BadRequestException("The VIN / serial number must be 4 to 32 letters or digits.");
      }
    }
    // Locked like reviewer-approve / certify, and re-checked under the lock: the kind can
    // only change while the document still waits for the reviewer, never during or after
    // the review (an approved Extended warranty must not turn into a shared Regular one).
    const document = await this.dataSource.transaction(async (manager) => {
      const doc = await manager.findOne(DocumentEntity, { where: { id }, lock: { mode: "pessimistic_write" } });
      if (!doc) throw new NotFoundException("Document not found");
      if (doc.currentRepository === DocumentRepository.CERTIFIED) {
        throw new ConflictException(
          "This warranty is already reviewed and certified, so its kind can't be changed here. Ask an admin."
        );
      }
      if (doc.currentRepository !== DocumentRepository.PENDING_REVIEW) {
        throw new ConflictException(`This warranty is ${doc.currentRepository}.`);
      }
      const [review] = await manager.query(`SELECT final_status::text AS status FROM reviews WHERE document_id = $1`, [id]);
      if (review && review.status !== "in_review") {
        throw new ConflictException(
          "Our team has already approved this warranty in review, so its kind can't be changed now. Please contact support."
        );
      }
      // Extended -> Regular: same duplicate rule as a Regular upload (one shared copy per truck).
      if (dto.warrantyKind === "regular" && doc.warrantyKind === "extended") {
        const match = await this.findLibraryMatch(doc.make, doc.model, doc.year, doc.yearTo);
        if (match && match.documentId !== doc.id) {
          throw this.uploadConflict(
            "already_on_platform",
            `The warranty for ${match.make} ${match.model} ${match.years} is already on the platform, so this can't become a second Regular copy. Keep it as Extended, or use the one on the platform.`,
            match
          );
        }
      }
      const patch: Partial<DocumentEntity> = { warrantyKind: dto.warrantyKind, kindConfirmed: true };
      if (vin !== undefined) patch.ownerVin = vin;
      if (dto.purchaseDate !== undefined) patch.ownerPurchaseDate = dto.purchaseDate;
      await manager.update(DocumentEntity, { id }, patch);
      return doc;
    });

    // Extended + VIN, uploaded by this user: link it to (or save) their vehicle.
    const finalVin = vin !== undefined ? vin : document.ownerVin;
    if (dto.warrantyKind === "extended" && finalVin && document.uploadedBy === viewer?.userId && !document.vehicleId) {
      try {
        const v = await this.vehiclesService.findOrCreateForUpload(document.uploadedBy, {
          assetType: document.assetType, make: document.make, model: document.model, year: document.year ?? null,
          vin: finalVin, purchaseDate: dto.purchaseDate ?? document.ownerPurchaseDate ?? null
        });
        if (v) await this.documentsRepository.update(id, { vehicleId: v.id });
      } catch (err: any) {
        this.logger.warn(`setWarrantyKind could not link a vehicle for ${id}: ${err?.message ?? err}`);
      }
    }
    this.logger.log(`setWarrantyKind documentId=${id} kind=${dto.warrantyKind} by=${viewer?.userId}`);
    // Staff marking someone's upload as Extended: it is now private to its owner and out of
    // review, so staff get a confirmation instead of the document.
    if (hiddenFromStaff({ warrantyKind: dto.warrantyKind, uploadedBy: document.uploadedBy }, viewer)) {
      return {
        documentId: id,
        warrantyKind: dto.warrantyKind,
        message: "Marked as Extended. It is now private to its owner and has left the review queue."
      };
    }
    return this.getDocumentFor(id, viewer);
  }

  async saveDocument(document: DocumentEntity) {
    // This function persists document changes made by review and pipeline modules.
    return this.documentsRepository.save(document);
  }

  async getPipelineEvents(documentId: string): Promise<any[]> {
    return this.dataSource.query(
      `SELECT id, act, stage, step_key, step_label, status, detail, duration_ms, sequence, created_at
       FROM pipeline_events WHERE document_id = $1 ORDER BY sequence ASC`,
      [documentId]
    );
  }

  async getDocumentSummary(documentId: string): Promise<any> {
    const doc = await this.documentsRepository.findOne({ where: { id: documentId } });
    if (!doc) {
      throw new NotFoundException("Document not found");
    }

    const schema = (doc.masterSchemaJson ?? {}) as Record<string, any>;
    const rows = Array.isArray(schema.coverage_components) ? schema.coverage_components : [];
    const withTime = rows.filter((r) => r?.coverage_period?.duration_months != null).length;
    const withMileage = rows.filter(
      (r) =>
        r?.coverage_period?.mileage_limit != null ||
        r?.coverage_period?.mileage_unit === "unlimited"
    ).length;

    return {
      documentId: doc.id,
      filename: doc.originalFilename,
      documentType: doc.documentType ?? schema?.document?.document_type ?? null,
      completeness: doc.completeness ?? 0,
      requiredFieldsMissing: doc.requiredFieldsMissing ?? true,
      warrantyType: doc.warrantyType,
      ...schema,
      stats: {
        coverage_count: rows.length,
        with_time_limit: withTime,
        with_mileage_limit: withMileage,
        with_limit_of_liability: rows.filter((r) => r?.limit_of_liability).length,
        with_deductible: rows.filter((r) => r?.deductible).length,
        extraction_confidence: schema?.document?.extraction_confidence ?? null
      }
    };
  }
}
