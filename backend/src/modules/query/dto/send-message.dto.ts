import { IsObject, IsOptional, IsString, IsUUID, MinLength } from "class-validator";

export class SendMessageDto {
  @IsString()
  @MinLength(2)
  content!: string;

  // Required in practice (the service refuses a message without it, with a friendly
  // message); optional here only so that refusal can explain what to do.
  @IsOptional()
  @IsUUID()
  documentId?: string;

  @IsOptional()
  @IsObject()
  context?: Record<string, unknown>;
}
