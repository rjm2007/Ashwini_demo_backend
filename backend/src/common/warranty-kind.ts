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
