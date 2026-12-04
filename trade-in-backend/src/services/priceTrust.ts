/**
 * Price rows that are not trade-in values and must never be quoted.
 *
 * "techapi-import" is a launch/retail figure from a public spec catalogue, and
 * "bootstrap" is a guess made when a model was added by name (copied from a
 * newer sibling, plus 8%). Quoting them paid $215 for a "good" Galaxy S2 and
 * $597 for a Pixel 3a XL — GoRecell pays under $100 for a Pixel 5. They stay
 * in the table as a starting point for staff; once staff save a price it is
 * "manual" and quotes normally.
 *
 * "catalog-seed" is the placeholder written when the starter catalog was loaded:
 * one number per device times fixed grade multipliers (defective = 40% of
 * flawless). On 2026-12-04 nineteen old tablets (iPad 3, Pixel C, Galaxy Tab S…)
 * all quoted the same $78 flawless / $31 broken from it, including sizes those
 * models never came in, and the iPad mini 4 "256GB" paid $31 broken where every
 * real size paid $6-7.
 */
export const UNTRUSTED_PRICE_SOURCES = ["techapi-import", "bootstrap", "catalog-seed"] as const;

/** SQL condition on a prices row (optionally aliased) that excludes them. */
export function trustedPriceSql(alias?: string): string {
  const col = alias ? `${alias}.source` : "source";
  return `COALESCE(${col}, '') NOT IN (${UNTRUSTED_PRICE_SOURCES.map((s) => `'${s}'`).join(", ")})`;
}
