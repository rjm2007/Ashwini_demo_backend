import { Injectable, Logger, NestMiddleware } from "@nestjs/common";
import { NextFunction, Request, Response } from "express";
import * as jwt from "jsonwebtoken";
import { DataSource } from "typeorm";
import { requireJwtSecret } from "../../modules/auth/jwt-secret";

/**
 * Verifies the Bearer token, then re-reads the user from the database so the
 * CURRENT role applies (a role change takes effect at once) and a deleted
 * user's token stops working. The token's own role claim is not trusted.
 */
@Injectable()
export class AuthMiddleware implements NestMiddleware {
  private readonly logger = new Logger(AuthMiddleware.name);

  constructor(private readonly dataSource: DataSource) {}

  async use(req: Request, _res: Response, next: NextFunction): Promise<void> {
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) {
      next();
      return;
    }
    const token = header.replace("Bearer ", "").trim();
    let decoded: Record<string, unknown>;
    try {
      decoded = jwt.verify(token, requireJwtSecret()) as Record<string, unknown>;
    } catch (_error) {
      // Invalid token: continue anonymous; RolesGuard rejects protected routes.
      next();
      return;
    }
    const userId = typeof decoded.userId === "string" ? decoded.userId : null;
    if (!userId || !/^[0-9a-f-]{36}$/i.test(userId)) {
      next();
      return;
    }
    try {
      const [row] = await this.dataSource.query(`SELECT id, email, role FROM users WHERE id = $1`, [userId]);
      if (row) {
        (req as Request & { user?: Record<string, unknown> }).user = {
          ...decoded,
          userId: row.id,
          email: row.email,
          role: row.role
        };
      }
    } catch (err: any) {
      this.logger.error(`user lookup failed: ${err?.message ?? err}`);
    }
    next();
  }
}
