/**
 * Model-year ranges. A Regular warranty covers documents.year .. documents.year_to
 * (year_to NULL = only `year`). A truck matches when its model year is inside the range;
 * two Regular warranties of the same make + model clash when their ranges overlap.
 */
import { BadRequestException } from "@nestjs/common";

export const MAX_YEAR_SPAN = 30;

/** SQL: the document `a` covers the model year in parameter `p` (e.g. "$2"). */
export function coversYearSql(a: string, p: string): string {
  return `(${p}::int BETWEEN ${a}.year AND COALESCE(${a}.year_to, ${a}.year))`;
}

/** SQL: the document `a` overlaps the range [from, to] given as parameters. */
export function overlapsYearsSql(a: string, fromP: string, toP: string): string {
  return `(${a}.year <= ${toP}::int AND COALESCE(${a}.year_to, ${a}.year) >= ${fromP}::int)`;
}

export function toYear(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : null;
}

/** Last model year covered (year_to, else year). */
export function lastYear(year: unknown, yearTo: unknown): number | null {
  return toYear(yearTo) ?? toYear(year);
}

export function coversYear(year: unknown, yearTo: unknown, y: number | null | undefined): boolean {
  const from = toYear(year);
  if (from === null || y === null || y === undefined) return false;
  return y >= from && y <= (lastYear(year, yearTo) as number);
}

/** "2019-2023" or "2021" (or null). */
export function yearLabel(year: unknown, yearTo: unknown): string | null {
  const from = toYear(year);
  if (from === null) return null;
  const to = toYear(yearTo);
  return to !== null && to > from ? `${from}–${to}` : String(from);
}

/**
 * Normalise a (year, yearTo) pair from user input: yearTo equal to year becomes null;
 * yearTo without year, before year, or a span over MAX_YEAR_SPAN is refused.
 */
export function checkYearRange(year: number | null | undefined, yearTo: number | null | undefined): number | null {
  if (yearTo === null || yearTo === undefined) return null;
  if (year === null || year === undefined) {
    throw new BadRequestException("Give the first model year (year) together with the last one (yearTo).");
  }
  if (yearTo === year) return null;
  if (yearTo < year) throw new BadRequestException("The last model year (yearTo) can't be before the first one (year).");
  if (yearTo - year > MAX_YEAR_SPAN) {
    throw new BadRequestException(`A warranty can cover at most ${MAX_YEAR_SPAN} model years.`);
  }
  return yearTo;
}
