import {
  BadRequestException,
  Body,
  Controller,
  Delete,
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
import { LibraryQueryDto } from "./dto/library.dto";
import { SetWarrantyKindDto } from "./dto/warranty-kind.dto";
import { hasControlChars } from "../../common/vehicle-key";
import { isAssetType, isWarrantyKind } from "../../common/warranty-kind";
import { UploadOptions } from "./documents.service";

/** Removes VIN / chassis / serial values anywhere in a JSON value (shared summaries). */
function stripIdentifiers<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => stripIdentifiers(v)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/^(vin|vins|vin_number|chassis|chassis_id|chassis_number|serial|serial_number|unit_number)$/i.test(k)) continue;
      out[k] = stripIdentifiers(v);
    }
    return out as T;
  }
  return value;
}

/** Reads the optional upload form fields (multipart, so everything arrives as text). */
function parseUploadOptions(body: Record<string, unknown> | undefined): UploadOptions {
  const b = body ?? {};
  const text = (key: string, max: number): string | null => {
    const v = b[key];
    if (v === undefined || v === null || v === "") return null;
    if (typeof v !== "string") throw new BadRequestException(`${key} must be text.`);
    const t = v.trim();
    if (t.length > max) throw new BadRequestException(`${key} is too long (max ${max} characters).`);
    if (hasControlChars(t)) throw new BadRequestException(`${key} must be plain text.`);
    return t || null;
  };
  const kind = text("warrantyKind", 20) ?? "regular";
  if (!isWarrantyKind(kind)) throw new BadRequestException('warrantyKind must be "regular" or "extended".');
  const assetType = text("assetType", 20);
  if (assetType !== null && !isAssetType(assetType)) throw new BadRequestException('assetType must be "truck" or "trailer".');
  const vehicleId = text("vehicleId", 36);
  if (vehicleId !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(vehicleId)) {
    throw new BadRequestException("vehicleId must be a UUID.");
  }
  const yearText = text("year", 4);
  let year: number | null = null;
  if (yearText !== null) {
    year = Number(yearText);
    if (!Number.isInteger(year) || year < 1900 || year > 2100) throw new BadRequestException("year must be a 4-digit number.");
  }
  const yearToText = text("yearTo", 4);
  let yearTo: number | null = null;
  if (yearToText !== null) {
    yearTo = Number(yearToText);
    if (!Number.isInteger(yearTo) || yearTo < 1900 || yearTo > 2100) {
      throw new BadRequestException("yearTo must be a 4-digit number.");
    }
  }
  const purchaseDate = text("purchaseDate", 10);
  if (purchaseDate !== null) {
    const d = new Date(`${purchaseDate}T00:00:00Z`);
    // Round trip: "2024-02-30" parses as 1 March, so compare the date back.
    if (!/^\d{4}-\d{2}-\d{2}$/.test(purchaseDate) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== purchaseDate) {
      throw new BadRequestException("purchaseDate must be a date (YYYY-MM-DD).");
    }
    if (d.getTime() > Date.now()) throw new BadRequestException("The purchase date cannot be in the future.");
  }
  return {
    warrantyKind: kind,
    assetType,
    vehicleId,
    make: text("make", 100),
    model: text("model", 100),
    year,
    yearTo,
    vin: text("vin", 64),
    purchaseDate
  };
}

const MAX_PDF_BYTES = 50 * 1024 * 1024;

@Controller("documents")
@UseGuards(RolesGuard)
export class DocumentsController {
  constructor(private readonly documentsService: DocumentsService) {}

  @Post("upload")
  // Every role may upload; uploads always land as pending_review and need human review.
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  // Multer stops reading at the limit (413) instead of buffering any size in memory.
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: MAX_PDF_BYTES, files: 1, fields: 12 } }))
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
    const options = parseUploadOptions((req as Request & { body?: Record<string, unknown> }).body);
    return this.documentsService.uploadDocument(file, req.user?.userId, documentType, req.user?.role, options);
  }

  // Static routes before ":id".
  @Get("library")
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  async library(@Query() query: LibraryQueryDto, @Req() req: Request & { user?: any }) {
    // Warranty Library: certified Regular warranties, shared with every driver.
    return this.documentsService.getLibrary(query, req.user);
  }

  @Get("pins")
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  async pins(@Req() req: Request & { user?: any }) {
    return this.documentsService.listPins(req.user);
  }

  @Post(":id/pin")
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  async pin(@Param("id", ParseUUIDPipe) id: string, @Req() req: Request & { user?: any }) {
    return this.documentsService.pin(id, req.user);
  }

  @Delete(":id/pin")
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  async unpin(@Param("id", ParseUUIDPipe) id: string, @Req() req: Request & { user?: any }) {
    return this.documentsService.unpin(id, req.user);
  }

  @Post(":id/warranty-kind")
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  async setWarrantyKind(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() dto: SetWarrantyKindDto,
    @Req() req: Request & { user?: any }
  ) {
    // The uploader's answer to "We found a VIN. Is this an Extended warranty?"
    return this.documentsService.setWarrantyKind(id, dto, req.user);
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
    await this.documentsService.getOwnDocumentFor(id, req.user);
    return this.documentsService.getPipelineEvents(id);
  }

  @Get(":id/summary")
  @Roles(UserRole.ADMIN, UserRole.REVIEWER, UserRole.USER)
  async getDocumentSummary(@Param("id", ParseUUIDPipe) id: string, @Req() req: Request & { user?: any }) {
    const visible = (await this.documentsService.getDocumentFor(id, req.user)) as { yours?: boolean };
    const summary = await this.documentsService.getDocumentSummary(id);
    // A library warranty seen by another driver: no uploader file name, no VIN / chassis / serial.
    if (visible.yours === false) return stripIdentifiers({ ...summary, filename: null });
    return summary;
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
    // Drivers: their own uploads, shared library warranties, or the warranty cited in one of their own defects.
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
