import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { CreateTicketDto } from "./dto/create-ticket.dto";
import { SupportTicketEntity } from "./entities/support-ticket.entity";

@Injectable()
export class SupportService {
  constructor(
    @InjectRepository(SupportTicketEntity)
    private readonly ticketRepo: Repository<SupportTicketEntity>
  ) {}

  async createTicket(dto: CreateTicketDto, user?: { userId?: string; role?: string }) {
    const userId = user?.userId;
    const staff = user?.role === "admin" || user?.role === "reviewer";
    if (dto.documentId) {
      // Staff: any document. Drivers: their own uploads, a library warranty (certified Regular),
      // or a warranty used in one of their defects.
      const rows = await this.ticketRepo.query(
        `SELECT 1 FROM documents d
          WHERE d.id = $1
            -- Staff may name any document except someone else's Extended warranty (private).
            AND (($3::boolean AND NOT (d.warranty_kind = 'extended' AND d.uploaded_by IS DISTINCT FROM $2))
                 OR d.uploaded_by = $2
                 OR (d.current_repository = 'certified' AND d.warranty_kind = 'regular')
                 OR EXISTS (SELECT 1 FROM defects f WHERE f.document_id = d.id AND f.created_by = $2))`,
        [dto.documentId, userId ?? null, staff]
      );
      if (!rows.length) throw new NotFoundException("Document not found");
    }
    if (dto.sessionId) {
      const rows = await this.ticketRepo.query(
        `SELECT 1 FROM query_sessions WHERE id = $1 AND user_id = $2`,
        [dto.sessionId, userId ?? null]
      );
      if (!rows.length) throw new NotFoundException("Session not found");
    }
    // Postgres text can't hold NUL characters: drop them instead of failing with a 500.
    const clean = (v?: string) => (v === undefined ? v : v.replace(/\u0000/g, ""));
    if (![dto.note, dto.question, dto.answerSnapshot].some((v) => (clean(v) ?? "").trim().length > 0)) {
      throw new BadRequestException("Please write a message for our team.");
    }
    const ticket = this.ticketRepo.create({
      documentId: dto.documentId,
      sessionId: dto.sessionId,
      raisedBy: userId,
      question: clean(dto.question),
      answerSnapshot: clean(dto.answerSnapshot),
      note: clean(dto.note),
      status: "open"
    });
    await this.ticketRepo.save(ticket);
    return { ticketId: ticket.id, status: "open" };
  }

  async listTickets(query: { status?: string; page?: number; limit?: number }) {
    const page = query.page || 1;
    const limit = query.limit || 20;
    const params: unknown[] = [];
    let where = "TRUE";
    if (query.status) {
      params.push(query.status);
      where = `t.status = $1`;
    }
    const [{ total }] = await this.ticketRepo.query(
      `SELECT COUNT(*)::int AS total FROM support_tickets t WHERE ${where}`,
      params
    );
    params.push(limit, (page - 1) * limit);
    const rows: Array<Record<string, any>> = await this.ticketRepo.query(
      `SELECT t.id, t.status, t.note, t.question, t.created_at, t.document_id, t.session_id,
              u.name AS raised_by_name, u.email AS raised_by_email,
              d.original_filename, d.make, d.model, d.year, d.warranty_kind,
              d.current_repository::text AS repository
         FROM support_tickets t
         LEFT JOIN users u ON u.id = t.raised_by
         LEFT JOIN documents d ON d.id = t.document_id
        WHERE ${where}
        ORDER BY (t.status = 'open') DESC, t.created_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    const data = rows.map((r) => ({
      ticketId: r.id,
      status: r.status,
      note: r.note ?? null,
      question: r.question ?? null,
      createdAt: r.created_at,
      raisedBy: { name: r.raised_by_name ?? null, email: r.raised_by_email ?? null },
      sessionId: r.session_id ?? null,
      document: r.document_id
        ? {
            documentId: r.document_id,
            // Extended warranties are private: no file name in the staff inbox.
            filename: r.warranty_kind === "extended" ? null : r.original_filename ?? null,
            make: r.make ?? null,
            model: r.model ?? null,
            year: r.year === null || r.year === undefined ? null : Number(r.year),
            warrantyKind: r.warranty_kind ?? null,
            repository: r.repository ?? null
          }
        : null
    }));
    return { data, total, page, limit };
  }

  async updateStatus(id: string, status: string) {
    const ticket = await this.ticketRepo.findOne({ where: { id } });
    if (!ticket) throw new NotFoundException("Ticket not found");
    ticket.status = status;
    await this.ticketRepo.save(ticket);
    return { ticketId: ticket.id, status: ticket.status };
  }
}
