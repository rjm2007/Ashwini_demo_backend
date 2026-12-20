import { IsDateString, IsInt, IsOptional, IsString, IsUUID, Min, MinLength, Max } from "class-validator";

export class CreateDefectDto {
  @IsUUID()
  documentId!: string;

  @IsString()
  @MinLength(3)
  reportedDefect!: string;

  @IsOptional()
  @IsDateString()
  purchaseDate?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(5_000_000)
  currentMileage?: number;
}
