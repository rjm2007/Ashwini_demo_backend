import { Controller, Get, Req, UseGuards } from "@nestjs/common";
import { Request } from "express";
import { RolesGuard } from "../../common/guards/roles.guard";
import { Roles } from "../../common/decorators/roles.decorator";
import { UserRole } from "../../common/enums/user-role.enum";
import { DashboardService } from "./dashboard.service";

@Controller("dashboard")
@UseGuards(RolesGuard)
@Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
export class DashboardController {
  constructor(private readonly dashboardService: DashboardService) {}

  @Get("stats")
  async getStats(@Req() req: Request & { user?: any }) {
    // Staff get system-wide counts; drivers get counts for their own uploads only.
    const staff = req.user?.role === UserRole.ADMIN || req.user?.role === UserRole.REVIEWER;
    return this.dashboardService.getStats(staff ? undefined : req.user?.userId ?? "");
  }
}
