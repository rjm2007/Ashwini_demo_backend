import { IsObject, IsOptional, IsString, MaxLength } from "class-validator";

/** The review checklist keys. When sent, every one must be true (see ReviewService). */
export const REVIEW_CHECKLIST_KEYS = ["makeModelYear", "warrantyKind", "readable", "notDuplicate"] as const;

export class ReviewerApproveDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  comment?: string;

  /** { makeModelYear, warrantyKind, readable, notDuplicate }: all true. Recorded on the document. */
  @IsOptional()
  @IsObject()
  checklist?: Record<string, unknown>;
}
