/**
 * One normalizer for the duplicate rule (same make + model + year), used by
 * upload, reviewer-approve, certify, restore, metadata edits and the defect
 * panel grouping. VIN / chassis never take part in it.
 *
 *   "Volvo Trucks", "VOLVO-truck", "Volvo\u200b Truck Inc." -> "volvo"
 *   "VNL 64T", "vnl-64t", "VNL64T"                           -> "vnl64t"
 */

// Zero-width and other invisible format characters, plus control characters.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]/g;
// Punctuation and symbols (hyphens, dots, slashes, commas, ampersands...).
const PUNCT = /[\p{P}\p{S}]/gu;

/** Trailing words that do not change which manufacturer is meant. Order: longest first. */
const GENERIC_MAKE_SUFFIXES: string[][] = [
  ["motor", "company"],
  ["truck", "company"],
  ["trucks"],
  ["truck"],
  ["inc"],
  ["llc"],
  ["ltd"],
  ["corp"],
  ["corporation"],
  ["co"],
  ["company"]
];

function baseNormalize(value?: string | null): string {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(INVISIBLE, "")
    .toLowerCase()
    .replace(PUNCT, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeMake(make?: string | null): string {
  const tokens = baseNormalize(make).split(" ").filter(Boolean);
  let changed = true;
  while (changed && tokens.length > 1) {
    changed = false;
    for (const suffix of GENERIC_MAKE_SUFFIXES) {
      // Never strip the make down to nothing ("Truck Co" stays "truck").
      if (tokens.length <= suffix.length) continue;
      const tail = tokens.slice(tokens.length - suffix.length);
      if (tail.every((t, i) => t === suffix[i])) {
        tokens.splice(tokens.length - suffix.length, suffix.length);
        changed = true;
        break;
      }
    }
  }
  return tokens.join(" ");
}

export function normalizeModel(model?: string | null): string {
  // Spaces are dropped too: "VNL 64T" and "VNL64T" are the same model.
  return baseNormalize(model).replace(/ /g, "");
}

/** "make|model|year" or null when make or year is missing. */
export function vehicleKey(make?: string | null, model?: string | null, year?: number | null): string | null {
  const mk = normalizeMake(make);
  if (!mk || year === null || year === undefined) return null;
  return `${mk}|${normalizeModel(model)}|${year}`;
}

/** True when the text holds control characters (refused in plain-text inputs). */
export function hasControlChars(value?: string | null): boolean {
  return /[\u0000-\u001f\u007f]/.test(String(value ?? ""));
}
