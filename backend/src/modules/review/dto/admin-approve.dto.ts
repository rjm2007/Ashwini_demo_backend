import { IsOptional, IsString, MaxLength } from "class-validator";

export class AdminApproveDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  comment?: string;
}
