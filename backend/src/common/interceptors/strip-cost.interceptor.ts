import { CallHandler, ExecutionContext, Injectable, NestInterceptor, StreamableFile } from "@nestjs/common";
import { Observable, map } from "rxjs";
import { UserRole } from "../enums/user-role.enum";

/**
 * Cost figures are admin-only. The AI response stored as defect / chat evidence
 * and the documents' metadata_json carry LLM spend (cost, turnCostUsd,
 * processing_cost*). This interceptor removes those keys, at any depth, from
 * every response sent to a non-admin (reviewers included). Admin responses are
 * untouched. Registered globally in app.module.ts.
 */
const COST_KEY = /^(cost|turncostusd|costusd|usdcost|usd_cost|total_cost_usd)$|^processing_cost/i;
const MAX_DEPTH = 40;

export function stripCost(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== "object" || depth > MAX_DEPTH) return value;
  if (
    value instanceof Date ||
    value instanceof StreamableFile ||
    Buffer.isBuffer(value) ||
    ArrayBuffer.isView(value) ||
    value instanceof ArrayBuffer
  ) {
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => stripCost(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (COST_KEY.test(k)) continue;
    out[k] = stripCost(v, depth + 1);
  }
  return out;
}

@Injectable()
export class StripCostInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== "http") return next.handle();
    const role = context.switchToHttp().getRequest()?.user?.role;
    if (role === UserRole.ADMIN) return next.handle();
    return next.handle().pipe(map((body) => stripCost(body)));
  }
}
