// Singapore Unique Entity Number (UEN) shapes, from the ACRA / UEN.gov.sg format rules:
//   A  nnnnnnnnX    businesses registered with ACRA (9 characters)
//   B  yyyynnnnnX   local companies registered with ACRA (10 characters)
//   C  TyyPQnnnnX   all other entities, T/S/R century prefix (10 characters)
// This checks the shape only. It does not prove that the entity exists.

export type UenKind = "business" | "local company" | "other entity";

export const cleanUen = (s: string): string => s.trim().toUpperCase().replace(/[\s-]/g, "");

export function uenKind(raw: string): UenKind | null {
  const u = cleanUen(raw);
  if (/^\d{8}[A-Z]$/.test(u)) return "business";
  if (/^(18|19|20)\d{2}\d{5}[A-Z]$/.test(u)) return "local company";
  if (/^[TSR]\d{2}[A-Z]{2}\d{4}[A-Z]$/.test(u)) return "other entity";
  return null;
}

/** Throws a clear error for a bad UEN. Returns the cleaned value. */
export function requireUen(raw: string, label = "UEN"): string {
  const u = cleanUen(raw);
  if (!uenKind(u)) {
    throw new Error(
      `${label} "${raw}" is not a valid Singapore UEN shape. Use 202012345A (local company), 53312345A (business), or T08GA0001A (other entity).`,
    );
  }
  return u;
}
