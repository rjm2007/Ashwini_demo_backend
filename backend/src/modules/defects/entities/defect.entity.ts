import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn
} from "typeorm";

@Entity("defects")
export class DefectEntity {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ name: "document_id", type: "uuid" })
  documentId!: string;

  /** The saved vehicle this defect was filed for (migration 014), if any. */
  @Column({ name: "vehicle_id", type: "uuid", nullable: true })
  vehicleId?: string | null;

  @Column({ name: "created_by", type: "uuid" })
  createdBy!: string;

  @Column({ name: "reported_defect", type: "text" })
  reportedDefect!: string;

  @Column({ name: "purchase_date", type: "date", nullable: true })
  purchaseDate?: Date;

  @Column({ name: "current_mileage", type: "int", nullable: true })
  currentMileage?: number;

  /** The asset was bought used (migration 016); the maker's warranty ran from inServiceDate. */
  @Column({ name: "bought_used", type: "boolean", nullable: true })
  boughtUsed?: boolean | null;

  @Column({ name: "in_service_date", type: "date", nullable: true })
  inServiceDate?: string | null;

  @Column({ nullable: true })
  make?: string;

  @Column({ name: "warranty_type", type: "varchar", length: 20, nullable: true })
  warrantyType?: string;

  @Column({ nullable: true })
  model?: string;

  @Column({ nullable: true })
  year?: number;

  @Column({ name: "primary_decision", nullable: true })
  primaryDecision?: string;

  @Column({ name: "primary_component", nullable: true })
  primaryComponent?: string;

  @Column({ name: "primary_coverage_id", type: "varchar", nullable: true })
  primaryCoverageId?: string;

  @Column({ name: "overall_confidence_score", type: "float", nullable: true })
  overallConfidenceScore?: number;

  @Column({ name: "context_json", type: "jsonb", nullable: true })
  contextJson?: Record<string, unknown>;

  @CreateDateColumn({ name: "created_at" })
  createdAt!: Date;

  @UpdateDateColumn({ name: "updated_at" })
  updatedAt!: Date;
}
