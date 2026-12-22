import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from "typeorm";
import { DocumentRepository, ProcessingStatus } from "./document-status.enum";

@Entity("documents")
export class DocumentEntity {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ name: "original_filename" })
  originalFilename!: string;

  @Column({ name: "s3_path" })
  s3Path!: string;

  @Column({ name: "current_repository", type: "enum", enum: DocumentRepository })
  currentRepository!: DocumentRepository;

  @Column({ name: "processing_status", type: "enum", enum: ProcessingStatus })
  processingStatus!: ProcessingStatus;

  @Column({ name: "uploaded_by" })
  uploadedBy!: string;

  @Column({ nullable: true })
  make?: string;

  @Column({ nullable: true })
  model?: string;

  @Column({ nullable: true })
  year?: number;

  /** Last model year this warranty covers (NULL = only `year`). See common/model-years.ts. */
  @Column({ name: "year_to", type: "int", nullable: true })
  yearTo?: number | null;

  @Column({ name: "warranty_type", type: "varchar", length: 20, default: "standard" })
  warrantyType!: string;

  @Column({ nullable: true })
  country?: string;

  @Column({ name: "metadata_json", type: "jsonb", nullable: true })
  metadataJson?: Record<string, unknown>;

  @Column({ name: "confidence_score", type: "float", nullable: true })
  confidenceScore?: number;

  @Column({ name: "error_message", type: "text", nullable: true })
  errorMessage?: string;

  @Column({ name: "document_type", nullable: true })
  documentType?: string;

  @Column({ name: "master_schema_json", type: "jsonb", nullable: true })
  masterSchemaJson?: Record<string, unknown>;

  @Column({ name: "document_tree_json", type: "jsonb", nullable: true })
  documentTreeJson?: Record<string, unknown>[];

  @Column({ name: "completeness", type: "float", nullable: true })
  completeness?: number;

  @Column({ name: 'required_fields_missing', default: true })
  requiredFieldsMissing!: boolean;

  @Column({ name: 'ai_summary_text', nullable: true })
  aiSummaryText?: string;

  @Column({ name: 'section_extracts_json', type: 'jsonb', nullable: true })
  sectionExtractsJson?: Record<string, unknown>[];

    @Column({ name: 'document_sections_json', type: 'jsonb', default: () => "'[]'::jsonb" })
    documentSectionsJson?: Record<string, unknown>[];

  /** SHA-256 (hex) of the uploaded PDF bytes; used to refuse exact re-uploads. */
  @Column({ name: "file_sha256", type: "text", nullable: true })
  fileSha256?: string | null;

  /** Set when certification was refused because this duplicates a certified warranty. */
  @Column({ name: "duplicate_of", type: "uuid", nullable: true })
  duplicateOf?: string | null;

  /** Where an archived document came from; restore puts it back there (migration 013). */
  @Column({ name: "archived_from", type: "text", nullable: true })
  archivedFrom?: string | null;

  /** "regular" (shared once certified) or "extended" (always private). Migration 014. */
  @Column({ name: "warranty_kind", type: "text", default: "regular" })
  warrantyKind!: string;

  /** "truck" or "trailer", as the uploader chose. */
  @Column({ name: "asset_type", type: "text", nullable: true })
  assetType?: string | null;

  /** VIN / serial the uploader typed (Extended warranties). */
  @Column({ name: "owner_vin", type: "varchar", length: 64, nullable: true })
  ownerVin?: string | null;

  /** Purchase date the uploader typed (Extended warranties). */
  @Column({ name: "owner_purchase_date", type: "date", nullable: true })
  ownerPurchaseDate?: string | null;

  /** The uploader's saved vehicle this warranty belongs to, if any. */
  @Column({ name: "vehicle_id", type: "uuid", nullable: true })
  vehicleId?: string | null;

  /** TRUE once the uploader answered "is this Extended?" or chose the kind knowingly. */
  @Column({ name: "kind_confirmed", type: "boolean", default: false })
  kindConfirmed!: boolean;

  @CreateDateColumn({ name: "uploaded_at" })
  uploadedAt!: Date;

  @UpdateDateColumn({ name: "updated_at" })
  updatedAt!: Date;
}
