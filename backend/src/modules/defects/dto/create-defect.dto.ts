import { IsDateString, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength } from "class-validator";
import { IsNotFutureDate } from "../../../common/validators/not-future-date";

export class CreateDefectDto {
  @IsUUID()
  documentId!: string;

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
}
