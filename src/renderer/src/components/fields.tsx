import { useEffect, useState } from "react";
import { parseBytes, speed } from "@shared/format";
import { cx } from "./ui";

/** a speed cap typed as "2 MB/s" or "500" (KB/s); empty = no cap */
export function CapField({ label, value, onChange, className }: { label: string; value: number; onChange(v: number): void; className?: string }) {
  const [text, setText] = useState(value > 0 ? speed(value) : "");
  useEffect(() => setText(value > 0 ? speed(value) : ""), [value]);
  const commit = () => {
    if (!text.trim()) return onChange(0);
    const v = parseBytes(text);
    if (v === null) setText(value > 0 ? speed(value) : "");
    else onChange(v);
  };
  return (
    <label className="flex flex-col gap-1.5">
      <span className="label">{label}</span>
      <input
        className={cx("field h-9 w-40 text-[13px]", className)}
        placeholder="No limit"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
    </label>
  );
}

/** a plain number, kept between min and max; a bad entry goes back to the last good one */
export function NumField({
  label,
  value,
  onChange,
  min,
  max,
  step = 1,
  suffix,
}: {
  label: string;
  value: number;
  onChange(v: number): void;
  min: number;
  max: number;
  step?: number;
  suffix?: string;
}) {
  const fmt = (v: number) => String(Number((Math.round(v / step) * step).toFixed(4)));
  const [text, setText] = useState(fmt(value));
  useEffect(() => setText(fmt(value)), [value]);
  const commit = () => {
    const v = Number(text.replace(",", "."));
    if (!Number.isFinite(v) || text.trim() === "") return setText(fmt(value));
    const next = Math.min(max, Math.max(min, v));
    setText(fmt(next));
    if (next !== value) onChange(next);
  };
  return (
    <label className="flex items-center gap-2">
      <input
        aria-label={label}
        inputMode="decimal"
        className="field h-9 w-20 text-center text-[13px] tabular-nums"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
      {suffix && <span className="text-[13px] text-ink-3">{suffix}</span>}
    </label>
  );
}
