import { Controller, Get, Req, UseGuards } from "@nestjs/common";
import { Request } from "express";
import { Roles } from "../../common/decorators/roles.decorator";
import { RolesGuard } from "../../common/guards/roles.guard";
import { UserRole } from "../../common/enums/user-role.enum";
import { AnalyticsService } from "./analytics.service";

@Controller("analytics")
@UseGuards(RolesGuard)
export class AnalyticsController {
  constructor(private readonly analyticsService: AnalyticsService) {}

  /** Reviewers get the review section only; admins get everything. */
  @Get("overview")
  @Roles(UserRole.ADMIN, UserRole.REVIEWER)
  async overview(@Req() req: Request & { user?: { role?: UserRole } }) {
    return this.analyticsService.getOverview(req.user?.role === UserRole.ADMIN ? "admin" : "reviewer");
  }
}
