import { GatewayTimeoutException } from "@nestjs/common";

/** Timeouts (ms) for calls to the AI service. */
export const AI_TIMEOUT = {
  /** Chat answers and defect verdicts: these run several LLM steps. */
  ANSWER: 120_000,
  /** Qdrant repository flip on review actions. */
  SET_REPOSITORY: 30_000,
  /** Everything else (voice translate, call summaries). */
  DEFAULT: 60_000,
  /** Upload-time PDF check (/internal/inspect-pdf). */
  INSPECT: 30_000,
  /** Fire-and-forget triggers (/internal/parse, /internal/process). */
  TRIGGER: 15_000
} as const;

export const AI_TIMEOUT_MESSAGE = "The AI service took too long to answer. Please try again.";

/** Single place that reads AI_SERVICE_URL. No trailing slash. */
export function aiServiceUrl(path = ""): string {
  const base = (process.env.AI_SERVICE_URL || "http://ai-service:8000").replace(/\/+$/, "");
  if (!path) return base;
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}

/** True when an error came from AbortSignal.timeout(). */
export function isTimeoutError(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

/**
 * fetch() against the AI service with a hard timeout. A timeout becomes a
 * 504 GatewayTimeoutException with a plain-English message; other network
 * errors are re-thrown unchanged so callers keep their own handling.
 */
export async function aiFetch(path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  try {
    return await fetch(aiServiceUrl(path), { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    if (isTimeoutError(err)) {
      throw new GatewayTimeoutException(AI_TIMEOUT_MESSAGE);
    }
    throw err;
  }
}
