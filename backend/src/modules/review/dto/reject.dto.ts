import { IsString, MaxLength, MinLength } from "class-validator";

export class RejectDto {
  @IsString()
  @MinLength(3)
  @MaxLength(2000)
  reason!: string;
}
