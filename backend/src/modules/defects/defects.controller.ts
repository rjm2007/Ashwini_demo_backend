import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { Request } from "express";
import { Roles } from "../../common/decorators/roles.decorator";
import { RolesGuard } from "../../common/guards/roles.guard";
import { UserRole } from "../../common/enums/user-role.enum";
import { DefectsService } from "./defects.service";
import { CreateDefectDto } from "./dto/create-defect.dto";
import { SendDefectMessageDto } from "./dto/send-defect-message.dto";

@Controller("defects")
@UseGuards(RolesGuard)
export class DefectsController {
  constructor(private readonly defectsService: DefectsService) {}

  // Must be registered before ":id" so "eligible-documents" isn't swallowed as an :id param.
  @Get("eligible-documents")
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  async listEligibleDocuments(@Req() req: Request & { user?: any }) {
    return this.defectsService.listEligibleDocuments(req.user);
  }

  // Also before ":id". Tells a driver whether their vehicle's warranty is usable yet.
  @Get("availability")
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  async availability(
    @Query("make") make?: string,
    @Query("model") model?: string,
    @Query("year") year?: string,
    @Req() req?: Request & { user?: any }
  ) {
    let parsedYear: number | undefined;
    if (year !== undefined && String(year).trim() !== "") {
      parsedYear = Number(year);
      if (!Number.isInteger(parsedYear) || parsedYear < 1900 || parsedYear > 2100) {
        throw new BadRequestException("Year must be a 4-digit number.");
      }
    }
    return this.defectsService.checkAvailability(make, model, parsedYear, req?.user);
  }

  @Post("voice-translate")
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  // 25 MB is the transcription provider's own limit; multer stops reading there (413).
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: 25 * 1024 * 1024, files: 1, fields: 5 } }))
  async voiceTranslate(@UploadedFile() file: Express.Multer.File) {
    if (!file) {
      throw new BadRequestException("Missing audio file");
    }
    return this.defectsService.transcribeVoiceToEnglish(file);
  }

  @Get()
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  async findAll(@Req() req: Request & { user?: any }) {
    return this.defectsService.findAll(req.user?.userId);
  }

  @Get(":id")
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  async findOne(@Param("id", ParseUUIDPipe) id: string, @Req() req: Request & { user?: any }) {
    return this.defectsService.findOne(id, req.user?.userId);
  }

  @Post()
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  async create(@Body() createDto: CreateDefectDto, @Req() req: Request & { user?: any }) {
    return this.defectsService.create(createDto, req.user?.userId, req.user);
  }

  @Post(":id/messages")
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  async addMessage(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() messageDto: SendDefectMessageDto,
    @Req() req: Request & { user?: any }
  ) {
    return this.defectsService.addMessage(id, messageDto.content, req.user?.userId, req.user);
  }
}
