import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Req, UseGuards } from "@nestjs/common";
import { Request } from "express";
import { Roles } from "../../common/decorators/roles.decorator";
import { RolesGuard } from "../../common/guards/roles.guard";
import { UserRole } from "../../common/enums/user-role.enum";
import { VehiclesService } from "./vehicles.service";
import { CreateVehicleDto, UpdateVehicleDto } from "./dto/vehicle.dto";

/** "My Vehicles": every role manages only its own saved vehicles. */
@Controller("vehicles")
@UseGuards(RolesGuard)
@Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
export class VehiclesController {
  constructor(private readonly vehiclesService: VehiclesService) {}

  @Get()
  async list(@Req() req: Request & { user?: any }) {
    return this.vehiclesService.list(req.user?.userId);
  }

  @Post()
  async create(@Body() dto: CreateVehicleDto, @Req() req: Request & { user?: any }) {
    return this.vehiclesService.create(dto, req.user?.userId);
  }

  @Get(":id")
  async get(@Param("id", ParseUUIDPipe) id: string, @Req() req: Request & { user?: any }) {
    return this.vehiclesService.getOwned(id, req.user?.userId);
  }

  @Get(":id/warranties")
  async warranties(@Param("id", ParseUUIDPipe) id: string, @Req() req: Request & { user?: any }) {
    const vehicle = await this.vehiclesService.getOwned(id, req.user?.userId);
    return this.vehiclesService.warrantiesFor(vehicle, req.user?.userId);
  }

  @Patch(":id")
  async update(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() dto: UpdateVehicleDto,
    @Req() req: Request & { user?: any }
  ) {
    return this.vehiclesService.update(id, dto, req.user?.userId);
  }

  @Delete(":id")
  async remove(@Param("id", ParseUUIDPipe) id: string, @Req() req: Request & { user?: any }) {
    return this.vehiclesService.remove(id, req.user?.userId);
  }
}
