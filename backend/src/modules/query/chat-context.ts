import { BadRequestException } from "@nestjs/common";

/** Whole context, serialized. The real one is a few KB at most. */
const MAX_CONTEXT_BYTES = 64 * 1024;
/** The previous defect verdict the ai-service echoes back for follow-ups. */
const MAX_LAST_RESULT_BYTES = 32 * 1024;

const str = (v: unknown, max: number): string | undefined =>
  typeof v === "string" ? v.slice(0, max) : undefined;

/**
 * Chat `context` is echoed between the browser and the ai-service. Keep only the
 * keys the ai-service reads (query_orchestrator / defect_workflow): vehicle
 * fields, eligibility (purchase_date, current_mileage), selectedCoverageId,
 * activeDefect and lastResult. Everything else is dropped; oversize input is a 400.
 */
export function sanitizeChatContext(input?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  let size = 0;
  try {
    size = Buffer.byteLength(JSON.stringify(input), "utf8");
  } catch {
    throw new BadRequestException("context is not valid JSON.");
  }
  if (size > MAX_CONTEXT_BYTES) {
    throw new BadRequestException("context is too large.");
  }

  const out: Record<string, unknown> = {};
  const set = (k: string, v: unknown) => {
    if (v !== undefined) out[k] = v;
  };
  set("documentId", str(input.documentId, 64));
  set("make", str(input.make, 100));
  set("model", str(input.model, 100));
  if (typeof input.year === "number" && Number.isInteger(input.year) && input.year >= 1900 && input.year <= 2100) {
    out.year = input.year;
  }
  if (input.selectedCoverageId === null) out.selectedCoverageId = null;
  else set("selectedCoverageId", str(input.selectedCoverageId, 200));
  set("activeDefect", str(input.activeDefect, 4000));

  const elig = input.eligibility;
  if (elig && typeof elig === "object" && !Array.isArray(elig)) {
    const e = elig as Record<string, unknown>;
    const eligibility: Record<string, unknown> = {};
    const pd = str(e.purchase_date, 40);
    if (pd) eligibility.purchase_date = pd;
    if (typeof e.current_mileage === "number" && Number.isFinite(e.current_mileage)) {
      if (e.current_mileage >= 0 && e.current_mileage <= 5_000_000) eligibility.current_mileage = e.current_mileage;
    } else {
      const cm = str(e.current_mileage, 20);
      if (cm) eligibility.current_mileage = cm;
    }
    out.eligibility = eligibility;
  }

  const lr = input.lastResult;
  if (lr && typeof lr === "object" && !Array.isArray(lr)) {
    if (Buffer.byteLength(JSON.stringify(lr), "utf8") <= MAX_LAST_RESULT_BYTES) out.lastResult = lr;
  }
  return out;
}
