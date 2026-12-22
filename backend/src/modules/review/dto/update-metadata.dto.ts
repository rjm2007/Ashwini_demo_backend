import { IsDateString, IsInt, IsOptional, IsString, Max, MaxLength, Min } from "class-validator";
import { IsNotFutureDate } from "../../../common/validators/not-future-date";

/**
 * The only fields a reviewer/admin may edit. There is deliberately no free-form
 * `metadataJson`: it let a caller overwrite internal keys (archive origin,
 * processing cost). Unknown keys are refused by the global ValidationPipe.
 */
export class UpdateMetadataDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  make?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  model?: string;

  @IsOptional()
  @IsInt()
  @Min(1900)
  @Max(2100)
  year?: number;

  /** Last model year when one warranty covers several (e.g. 2019-2023). null clears it. */
  @IsOptional()
  @IsInt()
  @Min(1900)
  @Max(2100)
  yearTo?: number | null;

  // Free text in the editor; the column is varchar(20). Certify recomputes it.
  @IsOptional()
  @IsString()
  @MaxLength(20)
  warrantyType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  country?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  vin?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  chassisId?: string;

  @IsOptional()
  @IsDateString()
  @IsNotFutureDate({ message: "The purchase date cannot be in the future." })
  purchase_date?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(5_000_000)
  current_mileage?: number;
}
