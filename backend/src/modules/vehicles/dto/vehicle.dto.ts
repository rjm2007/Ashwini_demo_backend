import { IsBoolean, IsDateString, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from "class-validator";
import { ASSET_TYPES } from "../../../common/warranty-kind";
import { IsNotFutureDate } from "../../../common/validators/not-future-date";

export class CreateVehicleDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  nickname?: string;

  @IsIn(ASSET_TYPES as unknown as string[])
  assetType!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  make!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  model!: string;

  @IsOptional()
  @IsInt()
  @Min(1900)
  @Max(2100)
  year?: number;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  vin?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  @IsNotFutureDate({ message: "The purchase date cannot be in the future." })
  purchaseDate?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(5_000_000)
  currentMileage?: number;

  /** Bought used (second-hand). */
  @IsOptional()
  @IsBoolean()
  boughtUsed?: boolean;

  /** Used assets: when it was first sold new / put into service (on or before purchaseDate). */
  @IsOptional()
  @IsDateString({ strict: true })
  @IsNotFutureDate({ message: "The in-service date cannot be in the future." })
  inServiceDate?: string | null;
}

export class UpdateVehicleDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  nickname?: string;

  @IsOptional()
  @IsIn(ASSET_TYPES as unknown as string[])
  assetType?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  make?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  model?: string;

  @IsOptional()
  @IsInt()
  @Min(1900)
  @Max(2100)
  year?: number;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  vin?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  @IsNotFutureDate({ message: "The purchase date cannot be in the future." })
  purchaseDate?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(5_000_000)
  currentMileage?: number;

  /** Bought used (second-hand). */
  @IsOptional()
  @IsBoolean()
  boughtUsed?: boolean;

  /** Used assets: when it was first sold new / put into service (on or before purchaseDate). */
  @IsOptional()
  @IsDateString({ strict: true })
  @IsNotFutureDate({ message: "The in-service date cannot be in the future." })
  inServiceDate?: string | null;
}
