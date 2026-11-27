import { useMemo, useState } from "react";
import { CONFIG_SEP } from "../lib/tradeInTypes";

/**
 * Step-by-step picker for devices priced per full configuration.
 *
 * GoRecell prices a Mac mini 2024 by processor first, then lists the memory + drive
 * combinations that processor ships with (M4 Pro 12-core: 24GB/512GB … 64GB/8TB). The catalog
 * stores each configuration as one key, "M4 Pro 12-Core, 16-Core GPU | 24GB RAM 512GB SSD", so
 * this asks one level at a time and only offers answers that exist after the earlier ones.
 * A level with a single possible answer is taken silently. Picking the last level hands the
 * whole key to `onPick`, which is the value the server prices.
 */
interface Props {
  options: string[];
  headings?: string[];
  value: string | null;
  onPick: (key: string) => void;
}

const split = (k: string) => k.split(CONFIG_SEP).map((s) => s.trim());

export function ConfigPicker({ options, headings, value, onPick }: Props) {
  const rows = useMemo(() => options.map((k) => ({ key: k, parts: split(k) })), [options]);
  const depth = useMemo(() => Math.max(1, ...rows.map((r) => r.parts.length)), [rows]);
  const [chosen, setChosen] = useState<string[]>(() => (value && options.includes(value) ? split(value).slice(0, -1) : []));

  // Walk forward through levels that leave only one answer.
  const path = [...chosen];
  let choices: string[] = [];
  for (;;) {
    const level = path.length;
    const match = rows.filter((r) => path.every((p, i) => r.parts[i] === p) && r.parts.length > level);
    choices = [...new Set(match.map((r) => r.parts[level]))];
    if (choices.length === 1 && level < depth - 1 && match.some((r) => r.parts.length > level + 1)) {
      path.push(choices[0]);
      continue;
    }
    break;
  }
  const level = path.length;
  const heading = headings?.[level] || "Configuration";

  const pick = (answer: string) => {
    const next = [...path, answer];
    const exact = rows.find((r) => r.parts.length === next.length && r.parts.every((p, i) => p === next[i]));
    if (exact) {
      setChosen(next.slice(0, -1));
      onPick(exact.key);
    } else {
      setChosen(next);
    }
  };

  return (
    <div className="form-block">
      {path.length ? (
        <div className="spec-trail">
          {path.map((p, i) => (
            <button
              key={`${i}-${p}`}
              type="button"
              className="spec-trail-item"
              title={headings?.[i] || undefined}
              onClick={() => setChosen(path.slice(0, i))}
            >
              {p}
            </button>
          ))}
        </div>
      ) : null}
      <h2 className="form-label">
        {heading} <span className="req">*</span>
      </h2>
      <div className="chip-row">
        {choices.map((c) => {
          const on = value ? split(value)[level] === c && path.every((p, i) => split(value)[i] === p) : false;
          return (
            <button key={c} type="button" className={`chip ${on ? "chip--on" : ""}`} onClick={() => pick(c)}>
              <span>{c}</span>
            </button>
          );
        })}
      </div>
      {depth > 1 ? (
        <p className="field-hint">
          Not sure? On a Mac, open the Apple menu &rsaquo; About This Mac; on Windows, Settings &rsaquo; System &rsaquo; About.
          We confirm the configuration when your device arrives.
        </p>
      ) : null}
    </div>
  );
}
