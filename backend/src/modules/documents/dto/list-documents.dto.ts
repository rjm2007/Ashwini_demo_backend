import { IsEnum, IsIn, IsInt, IsOptional, Max, Min } from "class-validator";
import { ASSET_TYPES, WARRANTY_KINDS } from "../../../common/warranty-kind";
import { Transform } from "class-transformer";
import { DocumentRepository, ProcessingStatus } from "../entities/document-status.enum";

export class ListDocumentsDto {
  @IsOptional()
  @IsEnum(DocumentRepository)
  repository?: DocumentRepository;

  @IsOptional()
  @IsEnum(ProcessingStatus)
  status?: ProcessingStatus;

  @IsOptional()
  @IsIn(WARRANTY_KINDS as unknown as string[])
  warrantyKind?: string;

  @IsOptional()
  @IsIn(ASSET_TYPES as unknown as string[])
  assetType?: string;

  @IsOptional()
  @Transform(({ value }) => Number(value))
  @IsInt()
  @Min(1)
  @Max(100000)
  page?: number = 1;

  @IsOptional()
  @Transform(({ value }) => Number(value))
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;
}
