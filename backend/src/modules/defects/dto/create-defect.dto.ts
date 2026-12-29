import { IsBoolean, IsDateString, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength } from "class-validator";
import { IsNotFutureDate } from "../../../common/validators/not-future-date";

/** Either vehicleId (a saved vehicle: its Extended warranty is checked first, then the
 *  Regular one) or documentId (one chosen warranty). */
export class CreateDefectDto {
  @IsOptional()
  @IsUUID()
  documentId?: string;

  @IsOptional()
  @IsUUID()
  vehicleId?: string;

  @IsString()
  @MinLength(3)
  @MaxLength(4000)
  reportedDefect!: string;

  @IsOptional()
  @IsDateString()
  @IsNotFutureDate({ message: "The purchase date cannot be in the future." })
  purchaseDate?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(5_000_000)
  currentMileage?: number;

  /** Overrides the saved vehicle's "bought used" for this check (or sets it with documentId). */
  @IsOptional()
  @IsBoolean()
  boughtUsed?: boolean;

  /** Used assets: original in-service date (first sold new). Used for the maker's warranty. */
  @IsOptional()
  @IsDateString()
  @IsNotFutureDate({ message: "The in-service date cannot be in the future." })
  inServiceDate?: string;
}
