/**
 * Every priced configuration of a GoRecell product, read from its wc-query-flow question tree.
 *
 * GoRecell asks a chain of questions per product. Some decide the configuration (processor,
 * graphics card, memory + drive, size, case material, model year…), some are add-ons
 * (charger, box, controller, network lock…) and one is the condition. A question can depend
 * on an earlier answer: its `requirement` names the rule id(s) that must have been picked
 * (Mac mini 2024: the memory/drive list differs for M4, M4 Pro 12-core and M4 Pro 14-core).
 *
 * The old sync took the first question that looked like storage and normalised its labels to
 * a capacity, so "M4 Pro 12-Core, 16-Core GPU → 24GB RAM 512GB SSD" collapsed to "24GB" and the
 * other processors' lists were never read. This walks the whole tree instead: one entry per
 * path through the configuration questions, carrying every rule on the path so the price is
 * computed exactly as GoRecell's own page does.
 */
import { isCompoundVariant, normalizeStorageLabel, VARIANT_SEP } from "../pricing-engine/deviceMatch.js";

export interface QueryRule {
  title: string;
  desc?: string;
  price: string;
  price_formate: string;
}
export interface QueryQuestion {
  title: string;
  requirement?: string;
  rules: Record<string, QueryRule>;
}
export type QueryData = Record<string, QueryQuestion>;

export type QuestionKind = "condition" | "addon" | "spec";

/** Things the customer includes or a lock/health deduction: priced on top of a configuration, not part of it. */
const ADDON =
  /includ|\bbox\b|\bband\b|charger|charging|cable|cover|s pen|controller|dock|joy-con|grip|keyboard|mouse|power supply|power cord|carrying case|base station|head strap|face cover|accessor|secondary drive|battery health|network type|lens|prescription|ethernet|stand\/mount|operating system|thunderbolt|dual screen|hdmi/i;

export function cleanText(s: string): string {
  return String(s ?? "")
    .replace(/&amp;/g, "&")
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#8217;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export function classifyQuestion(title: string): QuestionKind {
  const t = cleanText(title);
  if (/condition/i.test(t)) return "condition";
  if (ADDON.test(t)) return "addon";
  return "spec";
}

/** Short heading for a configuration question ("Select your Mac Mini's Processor" -> "Processor"). */
export function specHeading(title: string): string {
  const t = cleanText(title).toLowerCase();
  if (/graphics/.test(t)) return "Graphics card";
  if (/processor|chip/.test(t)) return "Processor";
  if (/memory and (hard drive|storage)|memory & storage|ram and|configuration|specs/.test(t)) return "Configuration";
  if (/\bram\b|memory/.test(t)) return "Memory (RAM)";
  if (/storage|capacity|hard drive|drive/.test(t)) return "Storage";
  if (/display|resolution/.test(t)) return "Display";
  if (/case material/.test(t)) return "Case";
  if (/glass/.test(t)) return "Glass";
  if (/size/.test(t)) return "Size";
  if (/lte|cellular/.test(t)) return "Cellular";
  if (/year/.test(t)) return "Model year";
  if (/model|version/.test(t)) return "Model";
  return "Configuration";
}

export interface SpecConfig {
  /** One answer per configuration question on this path, in page order. */
  parts: Array<{ question: string; option: string }>;
  /** The GoRecell rules picked on this path (all fixed-price). */
  rules: QueryRule[];
}

/**
 * The key a configuration is stored under (devices.storages / prices.storage).
 * A single plain capacity keeps the old short form ("256GB", "1TB", "44mm", "512GB SSD" -> "512GB") so
 * existing prices, offers and competitor matches keep working; a single richer answer stays as written
 * ("16GB RAM, 512GB SSD"); several answers are joined with " | ".
 */
export function configKey(parts: SpecConfig["parts"]): string {
  if (parts.length === 0) return "default";
  if (parts.length === 1) {
    const one = cleanText(parts[0].option);
    return isCompoundVariant(one) ? one : normalizeStorageLabel(one);
  }
  return parts.map((p) => cleanText(p.option)).join(VARIANT_SEP);
}

function requirementMet(q: QueryQuestion, chosen: Set<string>): boolean {
  const req = String(q.requirement ?? "").trim();
  if (!req) return true;
  return req
    .split(/[,\s]+/)
    .map((x) => x.trim())
    .filter(Boolean)
    .some((id) => chosen.has(id));
}

/** Every path through the configuration questions (capped, laptops can reach ~700). */
/**
 * An "add-on" question with no free answer is not optional: every shopper pays one of its prices.
 * GoRecell prices some products only that way (Google Pixel Watch 2 has no base price: GPS $50,
 * GPS + Cellular $75), so skipping it left the device with no offer at all.
 * - network type / stand: part of what the device is, so it becomes a configuration question;
 * - an accessory (charger, joy-cons, band, lens colour): its cheapest answer, normally "not
 *   included", is built into every configuration, the offer a shopper without it gets.
 */
const REQUIRED_SPEC = /network type|stand\/mount/i;
function isRequiredAddon(q: QueryQuestion): boolean {
  const rules = Object.values(q.rules || {});
  return (
    rules.length > 1 && // a lone priced answer is a tick box ("10 Gigabit Ethernet +$25"), not a choice
    rules.every((r) => String(r.price_formate || "fixed").toLowerCase() === "fixed" && Number(r.price) > 0)
  );
}

export function enumerateConfigs(data: QueryData, max = 3000, exclude?: QueryQuestion | null): SpecConfig[] {
  const spec = Object.entries(data).filter(([, q]) => {
    if (q === exclude) return false;
    const kind = classifyQuestion(q.title);
    return kind === "spec" || (kind === "addon" && isRequiredAddon(q) && REQUIRED_SPEC.test(cleanText(q.title)));
  });
  const baseline = Object.values(data).filter(
    (q) => q !== exclude && classifyQuestion(q.title) === "addon" && isRequiredAddon(q) && !REQUIRED_SPEC.test(cleanText(q.title)),
  );
  const out: SpecConfig[] = [];
  const walk = (k: number, chosen: Set<string>, parts: SpecConfig["parts"], rules: QueryRule[]) => {
    if (out.length >= max) return;
    if (k === spec.length) {
      const extra = baseline
        .filter((q) => requirementMet(q, chosen))
        .map((q) => Object.values(q.rules).reduce((a, b) => (Number(b.price) < Number(a.price) ? b : a)));
      out.push({ parts, rules: [...rules, ...extra] });
      return;
    }
    const [, q] = spec[k];
    const options = Object.entries(q.rules || {}).filter(([, r]) => String(r.price_formate || "fixed").toLowerCase() === "fixed");
    if (!requirementMet(q, chosen) || options.length === 0) {
      walk(k + 1, chosen, parts, rules);
      return;
    }
    for (const [rid, r] of options) {
      const next = new Set(chosen);
      next.add(rid);
      walk(k + 1, next, [...parts, { question: cleanText(q.title), option: cleanText(r.title) }], [...rules, r]);
    }
  };
  walk(0, new Set(), [], []);
  return out;
}

/**
 * GoRecell's price for a list of picked answers (wc-query-flow main.js):
 * fixed adds its amount; percent applies to the page base price, or, when that is 0,
 * to what has been added so far. Floor at the end.
 */
export function computeQueryFlowPriceMulti(rules: QueryRule[], pageBasePrice = 0): number {
  const seed = Number(pageBasePrice);
  let basePrice = Number.isFinite(seed) && seed > 0 ? seed : 0;
  let calc = 0;
  for (const r of rules) {
    const price = Number(r.price);
    if (String(r.price_formate || "fixed").toLowerCase() === "fixed") {
      calc += Number.isFinite(price) ? price : 0;
    } else {
      if (basePrice === 0) basePrice = calc > 0 ? calc : 0;
      if (!Number.isFinite(price) || basePrice === 0) continue;
      calc += (basePrice / 100) * Number(price.toFixed(3));
    }
  }
  return Number.isFinite(calc) && calc > 0 ? Math.floor(calc) : 0;
}
