/**
 * Regular vs Extended warranties (client meeting 2026-12-22).
 *
 * regular  = the maker's warranty, the same for every vehicle of a make+model+year.
 *            Once certified it is shared: every driver can find it in the library,
 *            open its PDF and use it for a defect.
 * extended = bought for ONE vehicle (VIN). Always private to its uploader.
 *
 * Anything a driver uploads is usable for THEIR OWN defects as soon as it is
 * indexed, while it waits for review. Review only decides whether a regular
 * warranty becomes shared.
 */
export const WARRANTY_KINDS = ["regular", "extended"] as const;
export type WarrantyKind = (typeof WARRANTY_KINDS)[number];

export const ASSET_TYPES = ["truck", "trailer"] as const;
export type AssetType = (typeof ASSET_TYPES)[number];

/** Repositories in which a document can still be used (not rejected or archived). */
export const LIVE_REPOSITORIES = ["pending_review", "reviewer_approved", "certified"] as const;

export function isWarrantyKind(v: unknown): v is WarrantyKind {
  return typeof v === "string" && (WARRANTY_KINDS as readonly string[]).includes(v);
}

export function isAssetType(v: unknown): v is AssetType {
  return typeof v === "string" && (ASSET_TYPES as readonly string[]).includes(v);
}

/** Upper-case, without spaces or dashes. Truck VINs are 17 characters, but serial
 *  numbers of other assets vary, so 4 to 32 letters/digits are accepted. */
export function normalizeVin(v?: string | null): string | null {
  const s = String(v ?? "").toUpperCase().replace(/[\s\-_.]/g, "");
  return s || null;
}

export function isValidVin(v: string): boolean {
  return /^[A-Z0-9]{4,32}$/.test(v);
}

/** SQL expression: the VIN the AI read from a document (alias d), or NULL. */
export const DETECTED_VIN_SQL = `COALESCE(
  NULLIF(d.metadata_json->>'vin', ''),
  NULLIF(d.master_schema_json->'vehicle'->'vin'->>'value', ''),
  NULLIF(d.metadata_json->>'chassis_id', ''),
  NULLIF(d.master_schema_json->'vehicle'->'chassis_id'->>'value', '')
)`;

/**
 * SQL expression: true when the AI read the document (alias d) as an Extended plan / service
 * contract ("BlueRoute Extended Service Contract"), whatever kind the uploader chose. Raises
 * the same "is this Extended?" question as a VIN does.
 */
export const LOOKS_EXTENDED_SQL = `(
  LOWER(COALESCE(d.master_schema_json->'warranty_program'->>'program_type', '')) LIKE 'extended%'
  OR LOWER(COALESCE(d.master_schema_json->'document'->>'document_type', '')) ~ '(extended|service_contract)'
)`;

/**
 * True when two VINs clearly name different vehicles. Tolerant of a partial VIN read from a
 * scan: one ending with the other (at least 6 characters) counts as the same vehicle.
 */
export function vinsDiffer(a?: string | null, b?: string | null): boolean {
  const x = String(a || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const y = String(b || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (x.length < 6 || y.length < 6) return false;
  if (x === y) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return !long.endsWith(short);
}
