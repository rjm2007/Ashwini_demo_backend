import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Req, UseGuards } from "@nestjs/common";
import { Request } from "express";
import { Roles } from "../../common/decorators/roles.decorator";
import { RolesGuard } from "../../common/guards/roles.guard";
import { UserRole } from "../../common/enums/user-role.enum";
import { ReviewService } from "./review.service";
import { UpdateMetadataDto } from "./dto/update-metadata.dto";
import { ReviewerApproveDto } from "./dto/reviewer-approve.dto";
import { AdminApproveDto } from "./dto/admin-approve.dto";
import { RejectDto } from "./dto/reject.dto";
import { ArchiveDto } from "./dto/archive.dto";

@Controller("review")
@UseGuards(RolesGuard)
export class ReviewController {
  constructor(private readonly reviewService: ReviewService) {}

  @Get("pending")
  @Roles(UserRole.REVIEWER, UserRole.ADMIN)
  async pending(@Req() req: Request & { user?: any }) {
    // This function returns documents pending reviewer/admin action.
    return this.reviewService.getPendingDocuments(req.user?.role);
  }

  @Get(":documentId/state")
  @Roles(UserRole.REVIEWER, UserRole.ADMIN)
  async state(@Param("documentId", ParseUUIDPipe) documentId: string, @Req() req: Request & { user?: any }) {
    // Returns the review state, with action flags for the caller's role only.
    return this.reviewService.getReviewState(documentId, req.user?.role);
  }

  @Patch(":documentId/metadata")
  @Roles(UserRole.REVIEWER, UserRole.ADMIN)
  async updateMetadata(
    @Param("documentId", ParseUUIDPipe) documentId: string,
    @Body() dto: UpdateMetadataDto,
    @Req() req: Request & { user?: any }
  ) {
    // Pending documents: reviewers and admins. Certified documents: admins only.
    return this.reviewService.updateMetadata(documentId, dto, req.user);
  }

  @Post(":documentId/reviewer-approve")
  @Roles(UserRole.REVIEWER, UserRole.ADMIN)
  async reviewerApprove(
    @Param("documentId", ParseUUIDPipe) documentId: string,
    @Body() dto: ReviewerApproveDto,
    @Req() req: Request & { user?: any }
  ) {
    // Step 1 of 2. Admins may do it too; the review row records who did.
    return this.reviewService.reviewerApprove(documentId, req.user?.userId, dto.comment, dto.checklist);
  }

  @Post(":documentId/admin-approve")
  @Roles(UserRole.ADMIN)
  async adminApprove(
    @Param("documentId", ParseUUIDPipe) documentId: string,
    @Body() dto: AdminApproveDto,
    @Req() req: Request & { user?: any }
  ) {
    // Step 2 of 2 (certify). Admin only, and only after step 1.
    return this.reviewService.adminApprove(documentId, req.user?.userId, dto.comment);
  }

  @Post(":documentId/reject")
  @Roles(UserRole.REVIEWER, UserRole.ADMIN)
  async reject(
    @Param("documentId", ParseUUIDPipe) documentId: string,
    @Body() dto: RejectDto,
    @Req() req: Request & { user?: any }
  ) {
    // This function rejects the document and archives it.
    return this.reviewService.reject(documentId, req.user?.userId, dto.reason);
  }

  @Post(":documentId/archive")
  @Roles(UserRole.REVIEWER, UserRole.ADMIN)
  async archive(
    @Param("documentId", ParseUUIDPipe) documentId: string,
    @Body() dto: ArchiveDto,
    @Req() req: Request & { user?: any }
  ) {
    // "Delete" in the UI: hides the document everywhere but keeps history. Admin can restore.
    return this.reviewService.archive(documentId, req.user?.userId, dto?.reason);
  }

  @Post(":documentId/restore")
  @Roles(UserRole.ADMIN)
  async restore(@Param("documentId", ParseUUIDPipe) documentId: string, @Req() req: Request & { user?: any }) {
    return this.reviewService.restore(documentId, req.user?.userId);
  }
}
