import { IsOptional, IsString, MaxLength } from "class-validator";

export class ReviewerApproveDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  comment?: string;
}
