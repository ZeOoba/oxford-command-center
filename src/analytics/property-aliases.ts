// src/analytics/property-aliases.ts
//
// The workbook's property ids (slug of the name) and the warehouse's (property_master) differ for a few
// names. One map and one lookup, so every join between the two stores uses the same id.

// ── PROPERTY_ALIASES ─────────────────────────────────────────────────────────
//
// Maps: slug(name) → id, for every CANON_PROPERTY where slug(name) !== id.
//
// Derived by running slug() over each CANON_PROPERTIES entry:
//   slug('FVC — Fairground Village Center / Sepich Portfolio (8 props)')
//     → 'fvc-fairground-village-center-sepich-portfolio-8-props'
//     ≠  'sepich-portfolio-columbus-oh-8-props'
//
//   slug('1851 S Club — Solar (25% roof project)')
//     → '1851-s-club-solar-25-roof-project'
//     ≠  '1851-s-club-solar'
//
// All other CANON_PROPERTIES have slug(name) === id (identity — no alias needed).

export const PROPERTY_ALIASES: Record<string, string> = {
  'fvc-fairground-village-center-sepich-portfolio-8-props': 'sepich-portfolio-columbus-oh-8-props',
  '1851-s-club-solar-25-roof-project': '1851-s-club-solar',
};

/** The property_master id for a workbook property id; unchanged when the two already agree. */
export const canonicalPropertyId = (id: string): string => PROPERTY_ALIASES[id] ?? id;
