import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from "@nestjs/common";
import { Request } from "express";
import { Roles } from "../../common/decorators/roles.decorator";
import { UserRole } from "../../common/enums/user-role.enum";
import { RolesGuard } from "../../common/guards/roles.guard";
import { CreateTicketDto } from "./dto/create-ticket.dto";
import { ListTicketsDto, UpdateTicketDto } from "./dto/ticket-admin.dto";
import { SupportService } from "./support.service";

@Controller("support")
@UseGuards(RolesGuard)
export class SupportController {
  constructor(private readonly supportService: SupportService) {}

  @Post("tickets")
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  async createTicket(@Body() dto: CreateTicketDto, @Req() req: Request & { user?: any }) {
    return this.supportService.createTicket(dto, req.user);
  }

  /** Staff support inbox: newest first, with who raised it and which warranty it is about. */
  @Get("tickets")
  @Roles(UserRole.ADMIN, UserRole.REVIEWER)
  async listTickets(@Query() query: ListTicketsDto) {
    return this.supportService.listTickets(query);
  }

  @Patch("tickets/:id")
  @Roles(UserRole.ADMIN, UserRole.REVIEWER)
  async updateTicket(@Param("id", ParseUUIDPipe) id: string, @Body() dto: UpdateTicketDto) {
    return this.supportService.updateStatus(id, dto.status);
  }
}
