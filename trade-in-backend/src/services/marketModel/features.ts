/**
 * Turn a catalogue device + a configuration label into numbers the price model can learn from.
 *
 * Everything here is parsed from text we already hold: the device name ("iPhone 15 Pro Max",
 * "Galaxy Tab S9 FE") and GoRecell's configuration key, which ranges from "256GB" to
 * "XPS 15 9520 | Intel Core i7 12th Gen. | 32GB RAM | 1TB SSD | OLED (3456 x 2160)".
 * A value that cannot be read stays NaN; the trees learn a separate branch for "unknown".
 */

/** Condition, worst to best, in GoRecell's own wording (what the scraped rows carry). */
export const GRADE_ORDER = ["broken", "cracked", "fair", "good", "excellent"] as const;
export type MarketGrade = (typeof GRADE_ORDER)[number];

/** Store grades (what customers pick) to GoRecell's grades. Mirrors STORE_TO_COMPETITOR. */
const STORE_TO_MARKET: Record<string, MarketGrade> = {
  flawless: "excellent",
  good: "good",
  average: "fair",
  fair: "cracked",
  defective: "broken",
};

/**
 * "fair" means two different things: GoRecell's fair is our "average", our fair is GoRecell's
 * "cracked". So the caller must say which vocabulary the grade is in.
 */
export function toMarketGrade(grade: string, kind: "store" | "market"): MarketGrade | null {
  const g = String(grade || "").toLowerCase().trim();
  if (kind === "store") return STORE_TO_MARKET[g] ?? null;
  return (GRADE_ORDER as readonly string[]).includes(g) ? (g as MarketGrade) : null;
}

export const NUMERIC_FEATURES = [
  "grade", // 0..4
  "lram", // log2 GB of memory
  "lssd", // log2 GB of storage / drive
  "cpu", // i3/i5/i7/i9, Ryzen 3-9, Core Ultra 5-9 (+1)
  "cgen", // CPU generation ("12th Gen")
  "apple", // Apple silicon: M1=1 ... Pro +1.5, Max +3, Ultra +4.5
  "cores", // GPU cores (Apple)
  "gpu", // discrete GPU: RTX 3070 -> 37, 4090 -> 49; integrated 0
  "oled", // OLED / 4K panel
  "mm", // watch case size
  "cell", // cellular / LTE
  "steel", // steel / titanium case
  "nano", // nano-texture glass
  "vyear", // a year in the configuration label
  "gen", // first number in the device name (iPhone *15*, Galaxy S*24*)
  "tier", // Pro Max, Ultra, Pro, Plus ... (index, 0 = base model)
  "nyear", // a year in the device name
] as const;

const APPLE_STEP: Record<string, number> = { pro: 1.5, max: 3, ultra: 4.5 };

function num(re: RegExp, s: string): number {
  const m = s.match(re);
  return m ? parseFloat(m[1]) : NaN;
}

function sizeGb(tok: string): number {
  const m = tok.trim().match(/^(\d+(?:\.\d+)?)\s*(TB|GB)$/i);
  if (!m) return NaN;
  return parseFloat(m[1]) * (m[2].toUpperCase() === "TB" ? 1024 : 1);
}

export function parseVariant(variant: string): Record<string, number> {
  const s = String(variant || "");
  const L = s.toLowerCase();
  const ram = num(/(\d+)\s*GB\s*(?:RAM|Unified|-RAM)/i, s);
  let ssd = num(/(\d+(?:\.\d+)?)\s*TB\s*SSD/i, s);
  ssd = Number.isNaN(ssd) ? num(/(\d+)\s*GB\s*SSD/i, s) : ssd * 1024;
  if (Number.isNaN(ssd)) {
    // Plain storage ("256GB", "1TB", "12GB-RAM 512GB"): the largest size that is not memory.
    const sizes: number[] = [];
    const re = /(\d+(?:\.\d+)?\s*(?:TB|GB))(?!\s*(?:RAM|-RAM|Unified))/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s))) {
      const v = sizeGb(m[1]);
      if (!Number.isNaN(v)) sizes.push(v);
    }
    if (sizes.length) ssd = Math.max(...sizes);
  }
  let cpu = NaN;
  let m = L.match(/\bi([3579])\b/) || L.match(/core i([3579])/);
  if (m) cpu = Number(m[1]);
  m = L.match(/ryzen\s*([3579])/);
  if (m) cpu = Number(m[1]);
  m = L.match(/ultra\s*([579])\b/);
  if (m) cpu = Number(m[1]) + 1;
  const cgen = num(/(\d+)(?:st|nd|rd|th)\s*gen/, L);
  let apple = NaN;
  m = L.match(/\bm([1-5])\s*(pro|max|ultra)?/);
  if (m) apple = Number(m[1]) + (m[2] ? APPLE_STEP[m[2]] : 0);
  const cores = num(/(\d+)-core gpu/, L);
  let gpu = NaN;
  m = L.match(/(?:rtx|gtx)\s*(\d{4})/);
  if (m) {
    const n = Number(m[1]);
    gpu = Math.floor(n / 1000) * 10 + (n % 100) / 10;
    const after = L.split(m[0])[1] ?? "";
    if (/^\s*ti\b/.test(after)) gpu += 0.5;
  }
  m = L.match(/rx\s*(\d{4})/);
  if (m) gpu = 35 + (Number(m[1]) % 1000) / 200;
  if (L.includes("integrated")) gpu = 0;
  return {
    lram: Number.isNaN(ram) ? NaN : Math.log2(ram),
    lssd: Number.isNaN(ssd) || ssd <= 0 ? NaN : Math.log2(ssd),
    cpu,
    cgen,
    apple,
    cores,
    gpu,
    oled: L.includes("oled") || L.includes("3840") || L.includes("uhd") ? 1 : 0,
    mm: num(/(\d{2})\s*mm/, L),
    cell: L.includes("cell") || L.includes("lte") ? 1 : 0,
    steel: L.includes("steel") || L.includes("titanium") ? 1 : 0,
    nano: L.includes("nano") ? 1 : 0,
    vyear: num(/\b(20[12]\d)\b/, s),
  };
}

const TIERS = ["pro max", "ultra", "pro", "plus", "max", "mini", "fe", "lite", "air", "edge", "fold", "flip", "xl", "se"];

export function parseName(name: string): { gen: number; tier: number; nyear: number; family: string } {
  const L = String(name || "").toLowerCase().replace(/\(.*?\)/g, " ");
  const tierIdx = TIERS.findIndex((t) => new RegExp(`\\b${t}\\b`).test(L));
  const family = L.replace(/\d+(\.\d+)?|\b(pro max|ultra|pro|plus|max|mini|fe|lite|air|edge|xl|se)\b|[^a-z ]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 3)
    .join(" ");
  return {
    gen: num(/(\d+(?:\.\d+)?)/, L),
    tier: tierIdx + 1,
    nyear: num(/\b(20[12]\d)\b/, String(name || "")),
    family,
  };
}

export function gradeIndex(g: MarketGrade): number {
  return GRADE_ORDER.indexOf(g);
}
