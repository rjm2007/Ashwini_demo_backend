import { coversYear, toYear, yearLabel } from "../../common/model-years";
import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { DataSource, Repository } from "typeorm";
import { VehicleEntity } from "./entities/vehicle.entity";
import { CreateVehicleDto, UpdateVehicleDto } from "./dto/vehicle.dto";
import { hasControlChars, normalizeMake, normalizeModel } from "../../common/vehicle-key";
import { DETECTED_VIN_SQL, isValidVin, LIVE_REPOSITORIES, normalizeVin, vinsDiffer } from "../../common/warranty-kind";

/** At most this many saved vehicles per driver (a fleet owner has a few brands, not hundreds). */
export const MAX_VEHICLES_PER_USER = 50;

/** One warranty as the vehicle screens and the defect flow see it. */
export type VehicleWarranty = {
  documentId: string;
  warrantyKind: string;
  make: string | null;
  model: string | null;
  year: number | null;
  /** Last model year the warranty covers (null = only `year`). */
  yearTo: number | null;
  /** "2019–2023" or "2021". */
  years: string | null;
  assetType: string | null;
  repository: string;
  processingStatus: string;
  /** Indexed and live: a defect can be checked against it now. */
  usable: boolean;
  /** Certified by the review team. */
  reviewed: boolean | null;
  /** Uploaded by the asking driver. */
  yours: boolean;
  ownerPurchaseDate?: string | null;
  uploadedAt?: string;
  /** Extended plan whose own text names a different VIN than this vehicle's: not used for it. */
  vinMismatch?: boolean;
  /** Last 6 characters of the VIN written in that plan (the driver's own file). */
  planVinEnd?: string | null;
};

export type RegularStatus =
  | "available"
  | "your_upload"
  | "processing"
  | "could_not_be_read"
  | "pending_review"
  | "not_found"
  | "needs_year";

export type VehicleWarranties = {
  extended: VehicleWarranty[];
  regular: VehicleWarranty | null;
  regularStatus: RegularStatus;
  message: string;
};

const REGULAR_MESSAGES: Record<RegularStatus, string> = {
  available: "The maker's warranty for this vehicle is on the platform.",
  your_upload: "Your uploaded warranty is ready to use. Our team is also reviewing it.",
  processing: "The warranty is still being read. Try again in a few minutes.",
  could_not_be_read:
    "We could not read your upload of the maker's warranty. Please upload a clear copy (a text PDF, not a photo) or contact support.",
  pending_review:
    "A warranty for this vehicle was uploaded and is waiting for our team's review. Upload your own copy to use it right away.",
  not_found: "We don't have the maker's warranty for this vehicle yet. Upload it and you can use it right away.",
  needs_year: "We have warranties for this model from more than one year. Add the vehicle's year so we pick the right one."
};

@Injectable()
export class VehiclesService {
  constructor(
    @InjectRepository(VehicleEntity)
    private readonly vehiclesRepo: Repository<VehicleEntity>,
    private readonly dataSource: DataSource
  ) {}

  private clean(value: string | undefined | null, field: string): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (hasControlChars(value)) throw new BadRequestException(`${field} must be plain text.`);
    return value.trim();
  }

  private cleanVin(value: string | undefined | null): string | null | undefined {
    if (value === undefined) return undefined;
    const vin = normalizeVin(value);
    if (vin && !isValidVin(vin)) {
      throw new BadRequestException("The VIN / serial number must be 4 to 32 letters or digits.");
    }
    return vin;
  }

  async list(userId: string) {
    return this.vehiclesRepo.find({ where: { userId }, order: { createdAt: "DESC" } });
  }

  async getOwned(id: string, userId: string): Promise<VehicleEntity> {
    const vehicle = await this.vehiclesRepo.findOne({ where: { id, userId } });
    if (!vehicle) throw new NotFoundException("Vehicle not found");
    return vehicle;
  }

  async create(dto: CreateVehicleDto, userId: string): Promise<VehicleEntity> {
    const count = await this.vehiclesRepo.count({ where: { userId } });
    if (count >= MAX_VEHICLES_PER_USER) {
      throw new BadRequestException(`You can save at most ${MAX_VEHICLES_PER_USER} vehicles.`);
    }
    const vin = this.cleanVin(dto.vin) ?? null;
    if (vin) {
      const existing = await this.findByVin(userId, vin);
      if (existing) {
        throw new ConflictException({ statusCode: 409, message: "You already saved a vehicle with this VIN.", vehicleId: existing.id });
      }
    }
    const make = this.clean(dto.make, "Make")!;
    const model = this.clean(dto.model, "Model")!;
    if (!make || !model) throw new BadRequestException("Make and model are required.");
    return this.vehiclesRepo.save(
      this.vehiclesRepo.create({
        userId,
        nickname: this.clean(dto.nickname, "Nickname") || null,
        assetType: dto.assetType,
        make,
        model,
        year: dto.year ?? null,
        vin,
        purchaseDate: dto.purchaseDate ?? null,
        currentMileage: dto.currentMileage ?? null,
        ...this.usedFields(!!dto.boughtUsed, dto.inServiceDate ?? null, dto.purchaseDate ?? null)
      })
    );
  }

  /** Bought used + in-service date, checked together: the date only means something for a
   *  used asset, and it can't be after this owner's purchase date. */
  private usedFields(boughtUsed: boolean, inServiceDate: string | null, purchaseDate: string | null) {
    if (!boughtUsed) return { boughtUsed: false, inServiceDate: null };
    if (inServiceDate && purchaseDate && inServiceDate > purchaseDate) {
      throw new BadRequestException("The original in-service date must be on or before the date you bought it.");
    }
    return { boughtUsed: true, inServiceDate: inServiceDate || null };
  }

  async update(id: string, dto: UpdateVehicleDto, userId: string): Promise<VehicleEntity> {
    const vehicle = await this.getOwned(id, userId);
    if (dto.vin !== undefined) {
      const vin = this.cleanVin(dto.vin);
      if (vin) {
        const other = await this.findByVin(userId, vin);
        if (other && other.id !== id) {
          throw new ConflictException({ statusCode: 409, message: "You already saved a vehicle with this VIN.", vehicleId: other.id });
        }
      }
      vehicle.vin = vin ?? null;
    }
    if (dto.nickname !== undefined) vehicle.nickname = this.clean(dto.nickname, "Nickname") || null;
    if (dto.assetType !== undefined) vehicle.assetType = dto.assetType;
    if (dto.make !== undefined) vehicle.make = this.clean(dto.make, "Make")!;
    if (dto.model !== undefined) vehicle.model = this.clean(dto.model, "Model")!;
    if (dto.year !== undefined) vehicle.year = dto.year;
    if (dto.purchaseDate !== undefined) vehicle.purchaseDate = dto.purchaseDate;
    if (dto.currentMileage !== undefined) vehicle.currentMileage = dto.currentMileage;
    if (dto.boughtUsed !== undefined || dto.inServiceDate !== undefined || dto.purchaseDate !== undefined) {
      Object.assign(vehicle, this.usedFields(
        dto.boughtUsed ?? vehicle.boughtUsed,
        dto.inServiceDate !== undefined ? dto.inServiceDate : vehicle.inServiceDate ?? null,
        vehicle.purchaseDate ?? null
      ));
    }
    if (!vehicle.make || !vehicle.model) throw new BadRequestException("Make and model are required.");
    return this.vehiclesRepo.save(vehicle);
  }

  /** Deleting a vehicle keeps its warranties and defects (their vehicle link is cleared). */
  async remove(id: string, userId: string) {
    const vehicle = await this.getOwned(id, userId);
    await this.vehiclesRepo.delete({ id: vehicle.id });
    return { deleted: true, id };
  }

  async findByVin(userId: string, vin: string): Promise<VehicleEntity | null> {
    return this.vehiclesRepo
      .createQueryBuilder("v")
      .where("v.user_id = :userId", { userId })
      .andWhere("UPPER(v.vin) = :vin", { vin: vin.toUpperCase() })
      .getOne();
  }

  /**
   * Used by upload: the vehicle the upload belongs to. Reuses a saved vehicle with the
   * same VIN; otherwise saves a new one when make and model are known. Returns null
   * when there is not enough to save.
   */
  async findOrCreateForUpload(
    userId: string,
    v: { assetType?: string | null; make?: string | null; model?: string | null; year?: number | null; vin?: string | null; purchaseDate?: string | null }
  ): Promise<VehicleEntity | null> {
    if (v.vin) {
      const existing = await this.findByVin(userId, v.vin);
      if (existing) return existing;
    }
    if (!v.make || !v.model) return null;
    const count = await this.vehiclesRepo.count({ where: { userId } });
    if (count >= MAX_VEHICLES_PER_USER) return null;
    return this.vehiclesRepo.save(
      this.vehiclesRepo.create({
        userId,
        assetType: v.assetType || "truck",
        make: v.make,
        model: v.model,
        year: v.year ?? null,
        vin: v.vin ?? null,
        purchaseDate: v.purchaseDate ?? null
      })
    );
  }

  /**
   * What covers this vehicle, for this driver:
   *  - extended: the driver's OWN Extended warranties for this vehicle (by link or VIN);
   *  - regular: the maker's warranty for its make+model+year. Preference: a certified
   *    shared one, then the driver's own upload (usable before review).
   * Someone else's Extended warranty is never returned.
   */
  async warrantiesFor(vehicle: VehicleEntity, userId: string): Promise<VehicleWarranties> {
    const live = [...LIVE_REPOSITORIES];
    const rows: Array<Record<string, any>> = await this.dataSource.query(
      `SELECT d.id, d.warranty_kind, d.make, d.model, d.year, d.year_to, d.asset_type,
              d.current_repository::text AS repository, d.processing_status::text AS status,
              d.uploaded_by, d.vehicle_id, d.owner_vin, d.owner_purchase_date, d.uploaded_at,
              ${DETECTED_VIN_SQL} AS detected_vin,
              CASE WHEN jsonb_typeof(d.master_schema_json->'coverage_components') = 'array'
                   THEN jsonb_array_length(d.master_schema_json->'coverage_components') ELSE 0 END AS coverage_count
         FROM documents d
        WHERE d.current_repository::text = ANY($1)
          AND (
                (d.uploaded_by = $2 AND (d.vehicle_id = $3 OR ($4::text IS NOT NULL AND UPPER(d.owner_vin) = $4::text)))
             OR (d.warranty_kind = 'regular' AND LOWER(COALESCE(d.make, '')) LIKE $5)
          )
        ORDER BY d.uploaded_at DESC`,
      [live, userId, vehicle.id, vehicle.vin ? vehicle.vin.toUpperCase() : null, `%${normalizeMake(vehicle.make).split(" ")[0] || ""}%`]
    );

    const myMake = normalizeMake(vehicle.make);
    const myModel = normalizeModel(vehicle.model);
    // Shared (other people's) warranties must match the model EXACTLY (normalised) and cover
    // the vehicle's model year (year..year_to) when both are known; the driver's own uploads
    // may match loosely ("VNL" ~ "VNL64T").
    // A vehicle with no model never matches by make alone.
    const sameVehicle = (r: Record<string, any>) => {
      if (!myMake || !myModel || normalizeMake(r.make) !== myMake) return false;
      const other = normalizeModel(r.model);
      if (!other) return false;
      const own = r.uploaded_by === userId;
      const modelOk = own ? other === myModel || other.includes(myModel) || myModel.includes(other) : other === myModel;
      if (!modelOk) return false;
      const y = toYear(r.year);
      if (vehicle.year === null || vehicle.year === undefined) return true;
      return coversYear(r.year, r.year_to, vehicle.year) || (own && y === null);
    };

    const toWarranty = (r: Record<string, any>): VehicleWarranty => ({
      documentId: r.id,
      warrantyKind: r.warranty_kind,
      make: r.make ?? null,
      model: r.model ?? null,
      year: r.year === null || r.year === undefined ? null : Number(r.year),
      yearTo: toYear(r.year_to),
      years: yearLabel(r.year, r.year_to),
      assetType: r.asset_type ?? null,
      repository: r.repository,
      processingStatus: r.status,
      usable: r.status === "processing_complete",
      // Extended warranties are never reviewed: null, not "not reviewed yet".
      reviewed: r.warranty_kind === "extended" ? null : r.repository === "certified",
      yours: r.uploaded_by === userId,
      ownerPurchaseDate: r.uploaded_by === userId ? r.owner_purchase_date ?? null : undefined,
      uploadedAt: r.uploaded_at
    });

    const linked = (r: Record<string, any>) =>
      r.uploaded_by === userId &&
      (r.vehicle_id === vehicle.id || (!!vehicle.vin && String(r.owner_vin || "").toUpperCase() === vehicle.vin.toUpperCase()));

    const extended = rows
      .filter((r) => r.warranty_kind === "extended" && linked(r))
      .map((r) => {
        const w = toWarranty(r);
        // A plan written for another truck (wrong file picked at upload): flag it, never use it.
        if (vehicle.vin && vinsDiffer(r.detected_vin, vehicle.vin)) {
          w.vinMismatch = true;
          w.planVinEnd = String(r.detected_vin).toUpperCase().replace(/[^A-Z0-9]/g, "").slice(-6);
        }
        return w;
      });

    const regularRows = rows.filter(
      (r) =>
        r.warranty_kind === "regular" &&
        // Shared (certified) ones, or the driver's own uploads; never someone else's pending upload.
        (r.repository === "certified" || r.uploaded_by === userId) &&
        (linked(r) || sameVehicle(r))
    );
    const regulars = regularRows.map(toWarranty);
    // No year on the vehicle and shared warranties from several years: don't guess.
    const sharedYears = new Set(regulars.filter((w) => !w.yours && !linked(regularRows.find((r) => r.id === w.documentId)!)).map((w) => w.years));
    if ((vehicle.year === null || vehicle.year === undefined) && sharedYears.size > 1 && !regulars.some((w) => w.yours)) {
      return { extended, regular: null, regularStatus: "needs_year", message: REGULAR_MESSAGES.needs_year };
    }
    // Among the driver's own unreviewed uploads, one with coverage rows (a real warranty)
    // beats one without (an invoice or letter uploaded by mistake), even if that one is newer.
    const hasCoverage = (w: VehicleWarranty) =>
      Number(regularRows.find((r) => r.id === w.documentId)?.coverage_count ?? 0) > 0;
    const pick =
      regulars.find((w) => w.reviewed && w.usable) ??
      regulars.find((w) => w.yours && w.usable && hasCoverage(w)) ??
      regulars.find((w) => w.yours && w.usable) ??
      regulars.find((w) => w.processingStatus !== "failed") ??
      // Only the driver's own unreadable upload: say so, don't tell them nothing exists.
      regulars.find((w) => w.yours && w.processingStatus === "failed") ??
      null;

    let regularStatus: RegularStatus;
    if (pick?.usable && pick.reviewed) regularStatus = "available";
    else if (pick?.usable) regularStatus = "your_upload";
    else if (pick?.processingStatus === "failed") regularStatus = "could_not_be_read";
    else if (pick) regularStatus = "processing";
    else {
      // Someone else's upload of this vehicle may be waiting for review: say so, without its id.
      const othersPending = rows.some(
        (r) =>
          r.warranty_kind === "regular" && r.uploaded_by !== userId && r.repository !== "certified" &&
          r.status !== "failed" && sameVehicle(r)
      );
      regularStatus = othersPending ? "pending_review" : "not_found";
    }

    return { extended, regular: pick, regularStatus, message: REGULAR_MESSAGES[regularStatus] };
  }
}
