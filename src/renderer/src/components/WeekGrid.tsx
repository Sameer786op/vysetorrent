import { motion } from "motion/react";
import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { DAYS, WEEK, cleanWeek, paint, slotOf } from "@shared/limits";
import { cx } from "./ui";

const hh = (h: number) => `${String(h).padStart(2, "0")}:00`;

/**
 * The week as 7 rows of 24 hours. Press and drag to mark hours (or unmark them, when the first
 * hour pressed was marked). Keyboard: arrows move, Space or Enter marks.
 */
export function WeekGrid({ week, onChange, now, disabled }: { week: string; onChange(w: string): void; now: Date; disabled?: boolean }) {
  const saved = cleanWeek(week);
  // while dragging, the marks drawn so far; saved when the press ends
  const [draft, setDraft] = useState<string | null>(null);
  const [focus, setFocus] = useState(() => slotOf(now));
  const mode = useRef<boolean | null>(null);
  const cells = useRef<(HTMLDivElement | null)[]>([]);
  const shown = draft ?? saved;
  const current = slotOf(now);

  const cellAt = (e: PointerEvent): number | null => {
    const el = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
    const c = el?.closest<HTMLElement>("[data-cell]")?.dataset.cell;
    return c === undefined ? null : Number(c);
  };
  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled || e.button !== 0) return;
    const c = cellAt(e);
    if (c === null) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    mode.current = shown[c] !== "1";
    setFocus(c);
    setDraft(paint(shown, [c], mode.current));
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (mode.current === null || draft === null) return;
    const c = cellAt(e);
    if (c !== null && (draft[c] === "1") !== mode.current) setDraft(paint(draft, [c], mode.current));
  };
  const up = () => {
    if (mode.current === null) return;
    mode.current = null;
    if (draft !== null && draft !== saved) onChange(draft);
    setDraft(null);
  };
  const key = (e: KeyboardEvent) => {
    const step: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -24, ArrowDown: 24 };
    if (e.key in step) {
      e.preventDefault();
      const next = (focus + step[e.key] + WEEK) % WEEK;
      setFocus(next);
      cells.current[next]?.focus();
    } else if ((e.key === " " || e.key === "Enter") && !disabled) {
      e.preventDefault();
      onChange(paint(saved, [focus], saved[focus] !== "1"));
    }
  };

  return (
    <div className={cx("select-none", disabled && "pointer-events-none opacity-45")}>
      <div className="grid grid-cols-[38px_1fr] gap-x-2">
        <div />
        <div className="grid grid-cols-24 pb-1 text-[10.5px] text-ink-3 tabular-nums">
          {Array.from({ length: 24 }, (_, h) => (
            <div key={h} className="text-left">
              {h % 3 === 0 ? String(h).padStart(2, "0") : ""}
            </div>
          ))}
        </div>
      </div>
      <div
        role="grid"
        aria-label="Hours that use the other limits"
        aria-disabled={disabled}
        className="grid grid-cols-[38px_1fr] gap-x-2 gap-y-[3px] touch-none"
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onKeyDown={key}
      >
        {DAYS.map((day, d) => (
          <div key={day} role="row" className="contents">
            <div role="rowheader" aria-label={day} className="flex items-center text-[11.5px] font-semibold text-ink-3">
              {day.slice(0, 3)}
            </div>
            <div className="grid grid-cols-24 gap-[3px]">
              {Array.from({ length: 24 }, (_, h) => {
                const c = d * 24 + h;
                const on = shown[c] === "1";
                return (
                  <div
                    key={h}
                    ref={(el) => {
                      cells.current[c] = el;
                    }}
                    role="gridcell"
                    data-cell={c}
                    tabIndex={c === focus ? 0 : -1}
                    aria-selected={on}
                    aria-label={`${day} ${hh(h)}`}
                    title={`${day} ${hh(h)}–${hh((h + 1) % 24)}${on ? " · other limits" : ""}`}
                    onFocus={() => setFocus(c)}
                    className={cx(
                      "relative h-[18px] cursor-pointer rounded-[5px] outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-holo-1",
                      on ? "bg-holo-1/70 hover:bg-holo-1/85" : "bg-panel-3 hover:bg-panel-3/60",
                      h % 6 === 0 && h > 0 && "ml-[3px]",
                    )}
                  >
                    {c === current && (
                      <motion.span
                        layoutId="week-now"
                        className="pointer-events-none absolute -inset-[2px] rounded-[6px] border-2 border-ink"
                        transition={{ type: "spring", stiffness: 400, damping: 34 }}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
