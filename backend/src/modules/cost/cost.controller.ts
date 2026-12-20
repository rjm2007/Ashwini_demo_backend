import { Controller, Get, Param, ParseUUIDPipe, UseGuards } from "@nestjs/common";
import { RolesGuard } from "../../common/guards/roles.guard";
import { Roles } from "../../common/decorators/roles.decorator";
import { UserRole } from "../../common/enums/user-role.enum";
import { CostService } from "./cost.service";

// LLM spend is admin-only (reviewers see review analytics, drivers see neither).
@Controller("cost")
@UseGuards(RolesGuard)
@Roles(UserRole.ADMIN)
export class CostController {
  constructor(private readonly costService: CostService) {}

  @Get("document/:id")
  async documentCost(@Param("id", ParseUUIDPipe) id: string) {
    return this.costService.getDocumentCost(id);
  }

  @Get("session/:id")
  async sessionCost(@Param("id", ParseUUIDPipe) id: string) {
    return this.costService.getSessionCost(id);
  }

  @Get("daily")
  async dailyCost() {
    return this.costService.getDailyCost();
  }
}
