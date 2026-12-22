import { IsDateString, IsIn, IsOptional, IsString, MaxLength } from "class-validator";
import { WARRANTY_KINDS } from "../../../common/warranty-kind";
import { IsNotFutureDate } from "../../../common/validators/not-future-date";

/** The uploader's answer to "We found a VIN. Is this an Extended warranty?" */
export class SetWarrantyKindDto {
  @IsIn(WARRANTY_KINDS as unknown as string[])
  warrantyKind!: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  vin?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  @IsNotFutureDate({ message: "The purchase date cannot be in the future." })
  purchaseDate?: string;
}
