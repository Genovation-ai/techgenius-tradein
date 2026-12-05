import type { StoreCondition } from "../pricing-engine/types.js";

/**
 * Researched prices for devices that had no price at all on 2026-12-04, so the
 * store hid them. GoRecell (the store's usual source) does not list any of them.
 * Each value is the like-new trade-in price in CAD; the other grades follow the
 * buyer the number came from. Sources, checked 2026-12-04:
 *
 *  - GoRecell pays more than these for the next-newer tablets (iPad mini 4
 *    16GB $65, iPad 6 32GB $80, Tab S5e 64GB $60), so the older ones stay below.
 *  - GoRecell: MacBook Air 13" 2020 (A2179, Intel i3 8GB) and MacBook Pro 13"
 *    2019 (1.4GHz i5 8GB) - the lowest processor of each, so a better machine
 *    is never underpaid by more than GoRecell's own processor step. Galaxy
 *    Watch4 40mm ($50) anchors the older 2018 Galaxy Watch.
 *  - UniverCell: Pixel 4, 4 XL, 4a, 4a 5G (exact, all four grades); iPad 5th
 *    gen 9.7" 2017 for the "iPad 9.7".
 *  - BankMyCell (top US buyback offer, taken 1:1 in CAD so it errs low): Pixel
 *    3, 3 XL, 3a, 3a XL, iPad Air 2, iPad mini 2/3.
 *  - No buyer lists the oldest ones (Pixel 2016/2, Galaxy S II-S4, iPad 3,
 *    iPad Air/mini 1st gen, Galaxy Tab S/S2/S3/P1000, Pixel C): set just below
 *    the nearest newer model a buyer does price, at recycling-level money.
 *  - Dell Latitude 7450 (2024, Core Ultra 5, CAD $2,069 new at Dell) and HP
 *    17-by2008ca (2019, i5-10210U, 1TB HDD): no buyback listing; set below the
 *    store's own GoRecell prices for Dell XPS machines of the same year.
 *
 * Not priced, on purpose: "Nothing Phone 4" (Nothing has released the 4a and
 * 4b, not a Phone 4) and "Jabra 75" (a VR entry with phone storage sizes).
 */

type Ladder = Record<StoreCondition, number>;

const r = (n: number) => Math.max(1, Math.round(n));

/** Phones from one like-new number, close to GoRecell's Galaxy A ladder: good 80%, fair 55%, cracked 20%, broken 8%. */
export const ladder = (v: number): Ladder => ({
  flawless: r(v),
  good: r(v * 0.8),
  average: r(v * 0.55),
  fair: r(v * 0.2),
  defective: r(v * 0.08),
});

/** Tablets, GoRecell's iPad ladder (-35% good, -65% fair, -82% cracked, -92% broken). */
export const tab = (v: number): Ladder => ({
  flawless: r(v),
  good: r(v * 0.65),
  average: r(v * 0.35),
  fair: r(v * 0.18),
  defective: r(v * 0.08),
});

/** GoRecell MacBook ladder: its own good/fair percents, cracked 25%, broken 10%. */
const mac = (v: number, goodOff: number, fairOff: number): Ladder => ({
  flawless: r(v),
  good: r(v * (1 - goodOff / 100)),
  average: r(v * (1 - fairOff / 100)),
  fair: r(v * 0.25),
  defective: r(v * 0.1),
});

/** UniverCell's four grades; cracked sits halfway between its fair and defective. */
const uc = (flawless: number, good: number, fair: number, defective: number): Ladder => ({
  flawless,
  good,
  average: fair,
  fair: r((fair + defective) / 2),
  defective,
});

export const MARKET_PRICES: Array<{ productId: string; variant: string; prices: Ladder; note: string }> = [];

function add(productId: string, note: string, sizes: Record<string, Ladder>) {
  for (const [variant, prices] of Object.entries(sizes)) MARKET_PRICES.push({ productId, variant, prices, note });
}

// Phones
add("google-pixel-4-6gb-64gb-4g", "UniverCell Pixel 4", { "64GB": uc(35, 30, 16, 4) });
add("google-pixel-4-xl-6gb-128gb-4g", "UniverCell Pixel 4 XL", { "128GB": uc(55, 45, 25, 6) });
add("google-pixel-4a-6gb-128gb-4g", "UniverCell Pixel 4a", { "128GB": uc(30, 25, 14, 3) });
add("google-pixel-4a-5g-6gb-128gb-5g", "UniverCell Pixel 4a 5G", { "128GB": uc(40, 35, 18, 4) });
add("google-pixel-3-4gb-64gb-4g", "BankMyCell top offer, Pixel 3 64GB", { "64GB": ladder(18) });
add("google-pixel-3-xl-4gb-64gb-4g", "BankMyCell top offer, Pixel 3 XL 64GB", { "64GB": ladder(30) });
add("google-pixel-3a-4gb-64gb-4g", "BankMyCell top offer, Pixel 3a", { "64GB": ladder(15) });
add("google-pixel-3a-xl-4gb-64gb-4g", "BankMyCell top offer, Pixel 3a XL", { "64GB": ladder(25) });
add("google-pixel-2-4gb-64gb-4g", "Below Pixel 3 (no buyer lists it)", { "64GB": ladder(12) });
add("google-pixel-2-xl-4gb-64gb-4g", "Below Pixel 3 XL (no buyer lists it)", { "64GB": ladder(15) });
add("google-pixel", "Below Pixel 2 (no buyer lists it)", { "128GB": ladder(8), "32GB": ladder(6) });
add("galaxy-s4", "Recycling value (no buyer lists it)", { "16GB": ladder(5), "32GB": ladder(5) });
add("galaxy-s3", "Recycling value (no buyer lists it)", { "16GB": ladder(4), "32GB": ladder(4), "64GB": ladder(4) });
add("galaxy-s2", "Recycling value (no buyer lists it)", { "16GB": ladder(3), "32GB": ladder(3) });

// Apple tablets
add("apple-ipad-9-7", "UniverCell iPad 5th gen 9.7 (Wi-Fi)", { "32GB": uc(20, 20, 9, 2), "128GB": uc(35, 35, 16, 4) });
add("apple-ipad-air-2", "BankMyCell top offer, iPad Air 2", {
  "16GB": tab(15),
  "32GB": tab(20),
  "64GB": tab(30),
  "128GB": tab(30),
});
add("apple-ipad-mini-3", "BankMyCell top offer, iPad mini 3", { "16GB": tab(30), "64GB": tab(32), "128GB": tab(35) });
add("apple-ipad-mini-2", "BankMyCell top offer, iPad mini 2", {
  "16GB": tab(21),
  "32GB": tab(22),
  "64GB": tab(22),
  "128GB": tab(23),
});
add("apple-ipad-air", "Below iPad Air 2 (no buyer lists it)", {
  "16GB": tab(8),
  "32GB": tab(10),
  "64GB": tab(12),
  "128GB": tab(15),
});
add("apple-ipad-3-wi-fi-1gb-1gb", "Recycling value (no buyer lists it)", { "16GB": tab(8), "32GB": tab(9), "64GB": tab(10) });
add("apple-ipad-mini-wi-fi", "Recycling value (no buyer lists it)", { "16GB": tab(8), "32GB": tab(9), "64GB": tab(10) });
add("apple-ipad-mini-wi-fi-plus-cellular", "Recycling value (no buyer lists it)", {
  "16GB": tab(10),
  "32GB": tab(11),
  "64GB": tab(12),
});

// Android tablets
add("google-pixel-c-3gb-3gb", "Below iPad Air 2 (no buyer lists it)", { "32GB": tab(20), "64GB": tab(25) });
add("samsung-galaxy-tab-s3-9-7", "Below Tab S5e (no buyer lists it)", { "32GB": tab(30) });
add("samsung-galaxy-tab-s2-9-7", "Below Tab S3 (no buyer lists it)", { "32GB": tab(15), "64GB": tab(17) });
add("samsung-galaxy-tab-s2-8-0", "Below Tab S3 (no buyer lists it)", { "32GB": tab(12), "64GB": tab(14) });
add("samsung-galaxy-tab-s-10-5", "Recycling value (no buyer lists it)", { "16GB": tab(8), "32GB": tab(9) });
add("samsung-galaxy-tab-s-10-5-lte", "Recycling value (no buyer lists it)", { "16GB": tab(10), "32GB": tab(11) });
add("samsung-galaxy-tab-s-8-4", "Recycling value (no buyer lists it)", { "16GB": tab(6), "32GB": tab(7) });
add("samsung-galaxy-tab-s-8-4-lte", "Recycling value (no buyer lists it)", { "16GB": tab(8), "32GB": tab(9) });
add("samsung-p1000-galaxy-tab", "Recycling value (no buyer lists it)", { "16GB": tab(2), "32GB": tab(2) });

// Watch
add("galaxy-watch-global-bluetooth-42mm", "Below GoRecell Galaxy Watch4 40mm ($50)", { "4GB": tab(20) });

// Laptops
add("a2179", "GoRecell MacBook Air 13 2020, Intel i3 8GB", {
  "256GB": mac(280, 13, 26),
  "512GB": mac(310, 13, 26),
  "1TB": mac(350, 13, 26),
});
add("macbook-pro-2019", "GoRecell MacBook Pro 13 2019, 1.4GHz i5 8GB", {
  "256GB": mac(350, 14, 28),
  "512GB": mac(400, 14, 28),
  "1TB": mac(450, 14, 28),
});
add("dell-latitude-7450", "Below the store's GoRecell XPS prices (no buyer lists it)", {
  "256GB": mac(450, 13, 27),
  "512GB": mac(480, 13, 27),
  "1TB": mac(520, 13, 27),
});
add("hp-17-by2008ca", "2019 i5-10210U, ships with a 1TB hard drive (no buyer lists it)", { "1TB": mac(90, 15, 30) });
