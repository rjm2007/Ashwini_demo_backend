import { IsOptional, IsString, IsUUID, MaxLength } from "class-validator";

export class CreateTicketDto {
  @IsOptional()
  @IsUUID()
  documentId?: string;

  @IsOptional()
  @IsUUID()
  sessionId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  question?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  answerSnapshot?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  note?: string;
}
