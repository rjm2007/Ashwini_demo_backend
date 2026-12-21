import { Injectable, NotFoundException } from "@nestjs/common";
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
      // Staff: any document. Drivers: their own uploads or a warranty used in one of their defects.
      const rows = await this.ticketRepo.query(
        `SELECT 1 FROM documents d
          WHERE d.id = $1
            AND ($3::boolean
                 OR d.uploaded_by = $2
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
    const ticket = this.ticketRepo.create({
      documentId: dto.documentId,
      sessionId: dto.sessionId,
      raisedBy: userId,
      question: dto.question,
      answerSnapshot: dto.answerSnapshot,
      note: dto.note,
      status: "open"
    });
    await this.ticketRepo.save(ticket);
    return { ticketId: ticket.id, status: "open" };
  }
}
