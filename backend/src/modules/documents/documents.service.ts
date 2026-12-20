import { ConflictException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { createHash } from "crypto";
import { DataSource, Repository } from "typeorm";
import { v4 as uuidv4 } from "uuid";
import { AI_TIMEOUT, aiFetch, aiServiceUrl } from "../../common/ai/ai-service";
import { DocumentEntity } from "./entities/document.entity";
import { DocumentRepository, ProcessingStatus } from "./entities/document-status.enum";
import { UserRole } from "../../common/enums/user-role.enum";

/** Who is asking. Drivers (role "user") only ever see documents they uploaded themselves. */
export type Viewer = { userId?: string; role?: string };
const isStaff = (v?: Viewer) => v?.role === UserRole.ADMIN || v?.role === UserRole.REVIEWER;
import { S3Service } from "./s3.service";
import { ListDocumentsDto } from "./dto/list-documents.dto";

@Injectable()
export class DocumentsService {
  private readonly logger = new Logger(DocumentsService.name);

  constructor(
    @InjectRepository(DocumentEntity)
    private readonly documentsRepository: Repository<DocumentEntity>,
    private readonly s3Service: S3Service,
    private readonly dataSource: DataSource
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

  async uploadDocument(file: Express.Multer.File, userId: string, documentType?: string, role?: string) {
    // Exact re-upload check by file content. Filenames are NOT compared:
    // different warranties are often named alike ("warranty.pdf").
    const fileSha256 = createHash("sha256").update(file.buffer).digest("hex");
    const existing = await this.documentsRepository
      .createQueryBuilder("d")
      .select(["d.id", "d.originalFilename", "d.make", "d.model", "d.year", "d.currentRepository", "d.uploadedBy"])
      .where("d.file_sha256 = :sha", { sha: fileSha256 })
      .andWhere("d.current_repository NOT IN (:...gone)", {
        gone: [DocumentRepository.REJECTED, DocumentRepository.ARCHIVED]
      })
      .orderBy("d.uploaded_at", "DESC")
      .getOne();
    if (existing) {
      this.logger.warn(
        `uploadDocument duplicate blocked sha256=${fileSha256} existingId=${existing.id} repository=${existing.currentRepository}`
      );
      await this.recordDuplicateEvent({
        kind: "file_hash",
        attemptedFilename: file.originalname,
        existingDocumentId: existing.id,
        userId: userId || null
      });
      throw new ConflictException({
        statusCode: 409,
        message: "This exact warranty file is already in the system.",
        // Drivers never get another user's document id or file name, only the vehicle.
        duplicateOf: {
          documentId: isStaff({ role }) || existing.uploadedBy === userId ? existing.id : null,
          filename: isStaff({ role }) || existing.uploadedBy === userId ? existing.originalFilename : null,
          make: existing.make ?? null,
          model: existing.model ?? null,
          year: existing.year ?? null,
          status: existing.currentRepository
        }
      });
    }

    const documentId = uuidv4();
    const s3Key = `private-session/${documentId}/original.pdf`;
    this.logger.log(
      `uploadDocument start documentId=${documentId} userId=${userId} filename="${file.originalname}" sizeBytes=${file.size} mime=${file.mimetype}`
    );

    this.logger.log(`uploadDocument s3 put -> ${s3Key}`);
    await this.s3Service.uploadFile(s3Key, file.buffer, file.mimetype);
    this.logger.log(`uploadDocument s3 put done documentId=${documentId}`);

    const document = this.documentsRepository.create({
      id: documentId,
      originalFilename: file.originalname,
      s3Path: s3Key,
      currentRepository: DocumentRepository.PENDING_REVIEW,
      processingStatus: ProcessingStatus.UPLOADED,
      uploadedBy: userId,
      fileSha256
    });
    await this.documentsRepository.save(document);
    this.logger.log(`uploadDocument postgres row created documentId=${documentId}`);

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

    this.logger.log(`uploadDocument done documentId=${documentId}`);
    return {
      documentId,
      filename: file.originalname,
      status: ProcessingStatus.UPLOADED,
      message: "Document uploaded and queued for processing."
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
    const counts: Array<{ id: string; n: number }> = data.length
      ? await this.dataSource.query(
          `SELECT id, CASE WHEN jsonb_typeof(master_schema_json->'coverage_components') = 'array'
                     THEN jsonb_array_length(master_schema_json->'coverage_components') ELSE 0 END AS n
             FROM documents WHERE id = ANY($1::uuid[])`,
          [data.map((d) => d.id)]
        )
      : [];
    const countById = new Map(counts.map((c) => [c.id, Number(c.n)]));
    const enriched = data.map((doc) => ({ ...doc, coverageCount: countById.get(doc.id) ?? 0 }));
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
    if (!isStaff(viewer) && document.uploadedBy !== viewer?.userId) {
      throw new NotFoundException("Document not found");
    }
    return document;
  }

  /**
   * A driver may open a PDF they uploaded, or the warranty cited in one of their own defects
   * (the "View in PDF" evidence panel). Nothing else.
   */
  async assertCanOpenFile(id: string, viewer?: Viewer) {
    const document = await this.getDocument(id);
    if (isStaff(viewer) || document.uploadedBy === viewer?.userId) return document;
    const rows = await this.dataSource.query(
      `SELECT 1 FROM defects WHERE document_id = $1 AND created_by = $2 LIMIT 1`,
      [id, viewer?.userId ?? null]
    );
    if (!rows.length) throw new NotFoundException("Document not found");
    return document;
  }

  async getPdfFile(id: string, viewer?: Viewer): Promise<{ buffer: Buffer; filename: string }> {
    const document = await this.assertCanOpenFile(id, viewer);
    const buffer = await this.s3Service.getObjectBuffer(document.s3Path);
    return { buffer, filename: document.originalFilename || "warranty.pdf" };
  }

  async getPdfSignedUrl(id: string, viewer?: Viewer) {
    // This function returns a secure temporary URL for document PDF.
    const document = await this.assertCanOpenFile(id, viewer);
    const url = await this.s3Service.getSignedUrl(document.s3Path, 300);
    return { url, expiresInSeconds: 300 };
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
