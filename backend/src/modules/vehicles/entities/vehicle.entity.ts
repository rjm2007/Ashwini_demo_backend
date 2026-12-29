import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from "typeorm";

/** A driver's saved vehicle ("My Vehicles", migration 014). */
@Entity("vehicles")
export class VehicleEntity {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ name: "user_id", type: "uuid" })
  userId!: string;

  @Column({ type: "varchar", length: 100, nullable: true })
  nickname?: string | null;

  @Column({ name: "asset_type", type: "text", default: "truck" })
  assetType!: string;

  @Column({ type: "varchar", length: 255 })
  make!: string;

  @Column({ type: "varchar", length: 255 })
  model!: string;

  @Column({ type: "int", nullable: true })
  year?: number | null;

  @Column({ type: "varchar", length: 64, nullable: true })
  vin?: string | null;

  @Column({ name: "purchase_date", type: "date", nullable: true })
  purchaseDate?: string | null;

  @Column({ name: "current_mileage", type: "int", nullable: true })
  currentMileage?: number | null;

  /** Bought used (second-hand): the maker's warranty runs from the in-service date (migration 016). */
  @Column({ name: "bought_used", type: "boolean", default: false })
  boughtUsed!: boolean;

  /** When the asset was first sold new / put into service (used assets only). */
  @Column({ name: "in_service_date", type: "date", nullable: true })
  inServiceDate?: string | null;

  @CreateDateColumn({ name: "created_at" })
  createdAt!: Date;

  @UpdateDateColumn({ name: "updated_at" })
  updatedAt!: Date;
}
