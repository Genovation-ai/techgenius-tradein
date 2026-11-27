import { describe, expect, it } from "vitest";
import {
  classifyQuestion,
  computeQueryFlowPriceMulti,
  configKey,
  enumerateConfigs,
  specHeading,
  type QueryData,
} from "../services/gorecellConfigs.js";
import { capacitiesMatch, isCompoundVariant, normalizeStorageLabel, storageLookupKeys } from "../pricing-engine/deviceMatch.js";

/**
 * GoRecell's Mac mini (2024) page, cut down: a processor question, one memory/drive question per
 * processor (each only shown after its processor), two add-ons and the condition.
 * The old sync read only the first memory/drive list and shortened "24GB RAM 512GB SSD" to "24GB".
 */
const macMini: QueryData = {
  "#p": {
    title: "Select your Mac Mini&#039;s Processor",
    rules: {
      "#pro14": { title: "M4 Pro 14-Core, 20-Core GPU", price: "", price_formate: "fixed" },
      "#pro12": { title: "M4 Pro 12-Core, 16-Core GPU", price: "", price_formate: "fixed" },
      "#m4": { title: "M4 10-Core, 10-Core GPU", price: "", price_formate: "fixed" },
    },
  },
  "#cfgM4": {
    title: "Select your Mac Mini&#039;s memory and hard drive capacity",
    requirement: "#m4",
    rules: {
      a: { title: "16GB RAM 256GB SSD", price: "490", price_formate: "fixed" },
      b: { title: "24GB RAM 512GB SSD", price: "840", price_formate: "fixed" },
    },
  },
  "#cfgPro12": {
    title: "Select your Mac Mini&#039;s memory and hard drive capacity",
    requirement: "#pro12",
    rules: {
      c: { title: "24GB RAM 512GB SSD", price: "1210", price_formate: "fixed" },
      d: { title: "48GB RAM 2TB SSD", price: "2100", price_formate: "fixed" },
      e: { title: "64GB RAM 8TB SSD", price: "2700", price_formate: "fixed" },
    },
  },
  "#cfgPro14": {
    title: "Select your Mac Mini&#039;s memory and hard drive capacity",
    requirement: "#pro14",
    rules: { f: { title: "64GB RAM 8TB SSD", price: "2800", price_formate: "fixed" } },
  },
  "#eth": {
    title: "What is your Mac Mini&#039;s Ethernet Speed?",
    rules: { g: { title: "10 Gigabit Ethernet", price: "25", price_formate: "fixed" } },
  },
  "#kb": {
    title: "Are you including the Magic Mouse and Keyboard?",
    rules: { h: { title: "Includes Magic Mouse and Keyboard", price: "25", price_formate: "fixed" } },
  },
  "#cond": {
    title: "What condition is your device?",
    rules: {
      fair: { title: "Fair", price: "-20", price_formate: "percent" },
      good: { title: "Good", price: "-9", price_formate: "percent" },
      new: { title: "Like New", price: "", price_formate: "percent" },
    },
  },
};

describe("GoRecell configuration tree", () => {
  it("lists every processor with its own memory/drive options, and nothing else", () => {
    const keys = enumerateConfigs(macMini).map((c) => configKey(c.parts));
    expect(keys).toEqual([
      "M4 Pro 14-Core, 20-Core GPU | 64GB RAM 8TB SSD",
      "M4 Pro 12-Core, 16-Core GPU | 24GB RAM 512GB SSD",
      "M4 Pro 12-Core, 16-Core GPU | 48GB RAM 2TB SSD",
      "M4 Pro 12-Core, 16-Core GPU | 64GB RAM 8TB SSD",
      "M4 10-Core, 10-Core GPU | 16GB RAM 256GB SSD",
      "M4 10-Core, 10-Core GPU | 24GB RAM 512GB SSD",
    ]);
  });

  it("prices a configuration exactly as GoRecell's page does", () => {
    const pro12 = enumerateConfigs(macMini).find((c) => configKey(c.parts).endsWith("24GB RAM 512GB SSD") && c.parts[0].option.includes("12-Core"))!;
    const cond = macMini["#cond"].rules;
    expect(computeQueryFlowPriceMulti([...pro12.rules, cond.new])).toBe(1210);
    expect(computeQueryFlowPriceMulti([...pro12.rules, cond.good])).toBe(1101); // 1210 - 9%
    expect(computeQueryFlowPriceMulti([...pro12.rules, cond.fair])).toBe(968); // 1210 - 20%
  });

  it("keeps add-ons and the condition out of the configuration", () => {
    expect(classifyQuestion("What is your Mac Mini&#039;s Ethernet Speed?")).toBe("addon");
    expect(classifyQuestion("Is the original box included?")).toBe("addon");
    expect(classifyQuestion("What is the Xbox&#039;s storage capacity?")).toBe("spec"); // "Xbox" is not a box
    expect(classifyQuestion("What is the condition of the console?")).toBe("condition");
    expect(specHeading("Select your Mac Mini&#039;s Processor")).toBe("Processor");
    expect(specHeading("Select your Mac Mini&#039;s memory and hard drive capacity")).toBe("Configuration");
  });

  it("keeps plain capacities in their old short form so existing prices still match", () => {
    expect(configKey([{ question: "Storage", option: "256 GB" }])).toBe("256GB");
    expect(configKey([{ question: "Storage", option: "512GB SSD" }])).toBe("512GB");
    expect(configKey([{ question: "Size", option: "44mm" }])).toBe("44mm");
    expect(configKey([{ question: "Config", option: "16GB RAM, 512GB SSD" }])).toBe("16GB RAM, 512GB SSD");
    expect(configKey([])).toBe("default");
  });

  it("never shortens a configuration key to a capacity or matches it to one", () => {
    const k = "M4 Pro 12-Core, 16-Core GPU | 24GB RAM 512GB SSD";
    expect(isCompoundVariant(k)).toBe(true);
    expect(normalizeStorageLabel(k)).toBe(k);
    expect(storageLookupKeys(k)).toEqual([k]);
    expect(capacitiesMatch(k, "24GB")).toBe(false);
    expect(normalizeStorageLabel("16GB RAM, 512GB SSD")).toBe("16GB RAM, 512GB SSD");
    expect(isCompoundVariant("128GB")).toBe(false);
    expect(isCompoundVariant("1TB SSD")).toBe(false);
    expect(normalizeStorageLabel("1024GB")).toBe("1TB");
  });
});

describe("add-on questions with no free answer", () => {
  const cond = {
    title: "What is the condition of the Watch?",
    rules: {
      f: { title: "Fair", price: "-50", price_formate: "percent" },
      n: { title: "Like New", price: "", price_formate: "fixed" },
    },
  };
  it("makes a fully priced network type a configuration (Pixel Watch 2 has no base price)", () => {
    const data: QueryData = {
      net: {
        title: "What is the watch&#039;s network type?",
        rules: { a: { title: "GPS + Cellular", price: "75", price_formate: "fixed" }, b: { title: "GPS", price: "50", price_formate: "fixed" } },
      },
      band: {
        title: "Will you include the watch&#039;s original band?",
        rules: { x: { title: "No OEM band", price: "", price_formate: "fixed" }, y: { title: "Includes OEM band", price: "40", price_formate: "fixed" } },
      },
      cond,
    };
    const cfgs = enumerateConfigs(data);
    expect(cfgs.map((c) => configKey(c.parts))).toEqual(["GPS + Cellular", "GPS"]);
    expect(computeQueryFlowPriceMulti([...cfgs[1].rules, cond.rules.n])).toBe(50);
    expect(computeQueryFlowPriceMulti([...cfgs[1].rules, cond.rules.f])).toBe(25);
  });
  it("builds the cheapest answer of a fully priced accessory into every configuration", () => {
    const data: QueryData = {
      st: { title: "What is the storage?", rules: { s: { title: "1TB", price: "", price_formate: "fixed" } } },
      ch: {
        title: "Will the original 65W charger be included?",
        rules: { a: { title: "No Charger", price: "550", price_formate: "fixed" }, b: { title: "Includes Charger", price: "600", price_formate: "fixed" } },
      },
      cond,
    };
    const cfgs = enumerateConfigs(data);
    expect(cfgs.map((c) => configKey(c.parts))).toEqual(["1TB"]);
    expect(computeQueryFlowPriceMulti([...cfgs[0].rules, cond.rules.n])).toBe(550);
  });
});

describe("condition question without the word condition", () => {
  it("is never enumerated as a configuration when the sync passes it as excluded", () => {
    const look = {
      title: "How does your device look?",
      rules: { a: { title: "Like New", price: "", price_formate: "fixed" }, b: { title: "Good", price: "-10", price_formate: "fixed" } },
    };
    const data: QueryData = {
      st: { title: "What is the storage?", rules: { s: { title: "128GB", price: "300", price_formate: "fixed" } } },
      look,
    };
    // without the guard "How does your device look?" reads as a spec and doubles the condition
    expect(enumerateConfigs(data).map((c) => configKey(c.parts))).toEqual(["128GB | Like New", "128GB | Good"]);
    expect(enumerateConfigs(data, 3000, look).map((c) => configKey(c.parts))).toEqual(["128GB"]);
  });
});
