import {
  BadRequestException,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { Request, Response } from "express";
import { Roles } from "../../common/decorators/roles.decorator";
import { RolesGuard } from "../../common/guards/roles.guard";
import { UserRole } from "../../common/enums/user-role.enum";
import { DocumentsService } from "./documents.service";
import { ListDocumentsDto } from "./dto/list-documents.dto";

const MAX_PDF_BYTES = 50 * 1024 * 1024;

@Controller("documents")
@UseGuards(RolesGuard)
export class DocumentsController {
  constructor(private readonly documentsService: DocumentsService) {}

  @Post("upload")
  // Every role may upload; uploads always land as pending_review and need human review.
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  // Multer stops reading at the limit (413) instead of buffering any size in memory.
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: MAX_PDF_BYTES, files: 1, fields: 5 } }))
  async upload(@UploadedFile() file: Express.Multer.File, @Req() req: Request & { user?: any }) {
    // This function validates a PDF file and delegates upload flow.
    if (!file) {
      throw new BadRequestException("Missing file");
    }
    if (file.mimetype !== "application/pdf") {
      throw new BadRequestException("Only PDF files are allowed");
    }
    if (file.size > MAX_PDF_BYTES) {
      throw new BadRequestException("File exceeds 50MB limit");
    }
    // The mime type comes from the browser; check the bytes really are a PDF.
    if (!file.buffer || file.size < 5 || file.buffer.subarray(0, 5).toString("latin1") !== "%PDF-") {
      throw new BadRequestException("This file is not a valid PDF.");
    }
    if (!file.originalname || file.originalname.length > 255) {
      throw new BadRequestException("The file name must be 1 to 255 characters long.");
    }
    const rawType = (req as Request & { body?: { documentType?: unknown } }).body?.documentType;
    if (typeof rawType === "string" && rawType.length > 100) {
      throw new BadRequestException("documentType is too long.");
    }
    const documentType = typeof rawType === "string" ? rawType : undefined;
    return this.documentsService.uploadDocument(file, req.user?.userId, documentType, req.user?.role);
  }

  @Get()
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  async list(@Query() query: ListDocumentsDto, @Req() req: Request & { user?: any }) {
    // This function returns paginated documents (drivers: only their own uploads).
    return this.documentsService.listDocuments(query, req.user);
  }

  @Get(":id/events")
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  async getPipelineEvents(@Param("id", ParseUUIDPipe) id: string, @Req() req: Request & { user?: any }) {
    await this.documentsService.getDocumentFor(id, req.user);
    return this.documentsService.getPipelineEvents(id);
  }

  @Get(":id/summary")
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  async getDocumentSummary(@Param("id", ParseUUIDPipe) id: string, @Req() req: Request & { user?: any }) {
    await this.documentsService.getDocumentFor(id, req.user);
    return this.documentsService.getDocumentSummary(id);
  }

  @Get(":id")
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  async getById(@Param("id", ParseUUIDPipe) id: string, @Req() req: Request & { user?: any }) {
    // This function returns a single document by id (drivers: only their own uploads).
    return this.documentsService.getDocumentFor(id, req.user);
  }

  @Get(":id/file")
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  async getFile(
    @Param("id", ParseUUIDPipe) id: string,
    @Req() req: Request & { user?: any },
    @Res({ passthrough: true }) res: Response
  ) {
    // Drivers: their own uploads, or the warranty cited in one of their own defects.
    const { buffer, filename } = await this.documentsService.getPdfFile(id, req.user);
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${filename.replace(/[^\w.\- ]+/g, "_")}"`,
      "Cache-Control": "private, max-age=300"
    });
    return new StreamableFile(buffer);
  }

  @Get(":id/pdf-url")
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  async getPdfUrl(@Param("id", ParseUUIDPipe) id: string, @Req() req: Request & { user?: any }) {
    // This function returns signed PDF URL (same access rule as :id/file).
    return this.documentsService.getPdfSignedUrl(id, req.user);
  }
}
