import { IsObject, IsOptional, IsString, IsUUID, MaxLength, MinLength } from "class-validator";

export class SendMessageDto {
  @IsString()
  @MinLength(2)
  @MaxLength(4000)
  content!: string;

  // Required in practice (the service refuses a message without it, with a friendly
  // message); optional here only so that refusal can explain what to do.
  @IsOptional()
  @IsUUID()
  documentId?: string;

  // Only known keys are kept, with size caps: see sanitizeChatContext.
  @IsOptional()
  @IsObject()
  context?: Record<string, unknown>;
}
