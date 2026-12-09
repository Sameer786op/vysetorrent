import { AnimatePresence, motion } from "motion/react";
import { Loader2, X } from "lucide-react";
import { useEffect, useId, type ButtonHTMLAttributes, type ReactNode } from "react";

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

type Variant = "primary" | "holo" | "solid" | "ghost" | "danger" | "line";

/** the springs every moving part shares, so the app feels like one thing */
export const spring = { type: "spring" as const, stiffness: 520, damping: 40 };
export const softSpring = { type: "spring" as const, stiffness: 300, damping: 30 };

export function Button({
  variant = "solid",
  size = "md",
  icon,
  busy,
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md" | "lg"; icon?: ReactNode; busy?: boolean }) {
  const pill = variant === "primary" || variant === "holo";
  const sizes = {
    sm: cx("h-8 px-3 text-[13px] gap-1.5", pill ? "rounded-full px-3.5" : "rounded-[10px]"),
    md: cx("h-10 px-4 text-sm gap-2", pill ? "rounded-full px-5" : "rounded-xl"),
    lg: cx("h-12 px-6 text-[15px] gap-2.5", pill ? "rounded-full px-7" : "rounded-2xl"),
  };
  const looks: Record<Variant, string> = {
    primary:
      "bg-ink text-[#0a0a0b] font-bold shadow-[0_8px_24px_-10px_rgb(255_255_255/0.45)] hover:bg-white hover:shadow-[0_10px_32px_-8px_rgb(255_255_255/0.55)]",
    holo: "holo-bg text-on-holo font-bold shadow-[0_8px_26px_-10px_rgb(180_92_255/0.6)] hover:brightness-110 hover:shadow-[0_10px_34px_-8px_rgb(180_92_255/0.8)]",
    solid: "bg-panel-2 hover:bg-panel-3 border border-line text-ink font-semibold",
    ghost: "hover:bg-panel-2 text-ink-2 hover:text-ink font-semibold",
    danger: "bg-bad/15 hover:bg-bad/25 border border-bad/30 text-bad font-semibold",
    line: "border border-line-2 hover:border-ink-3 hover:bg-panel text-ink font-semibold",
  };
  return (
    <button
      type="button"
      {...rest}
      disabled={rest.disabled || busy}
      className={cx(
        "no-drag relative inline-flex shrink-0 items-center justify-center whitespace-nowrap transition-[background-color,border-color,box-shadow,color,filter,transform] duration-150 select-none active:scale-[0.97] disabled:pointer-events-none disabled:opacity-45",
        sizes[size],
        looks[variant],
        className,
      )}
    >
      {busy ? <Loader2 className="size-4 animate-spin" /> : icon}
      {children}
    </button>
  );
}

export function IconButton({
  label,
  className,
  children,
  active,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; active?: boolean }) {
  return (
    <button
      type="button"
      {...rest}
      aria-label={label}
      title={rest.title ?? label}
      className={cx(
        "no-drag inline-flex size-9 shrink-0 items-center justify-center rounded-xl text-ink-2 transition-[background-color,color,transform] duration-150 hover:bg-panel-2 hover:text-ink active:scale-95 disabled:pointer-events-none disabled:opacity-40",
        active && "bg-panel-3 text-ink",
        className,
      )}
    >
      {children}
    </button>
  );
}

export function Segmented<T extends string | number>({
  value,
  options,
  onChange,
  size = "md",
  className,
  label,
}: {
  value: T;
  options: { value: NoInfer<T>; label: ReactNode; hint?: string }[];
  onChange(v: NoInfer<T>): void;
  size?: "sm" | "md";
  className?: string;
  label?: string;
}) {
  const id = useId();
  return (
    <div className={cx("inline-flex rounded-xl border border-line bg-black/30 p-1", className)} role="radiogroup" aria-label={label}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            type="button"
            key={String(o.value)}
            role="radio"
            aria-checked={on}
            title={o.hint}
            onClick={() => onChange(o.value)}
            className={cx(
              "relative flex-1 rounded-[9px] font-semibold whitespace-nowrap transition-colors duration-150",
              size === "sm" ? "h-7 px-2.5 text-xs" : "h-8 px-3.5 text-[13px]",
              on ? "text-ink" : "text-ink-3 hover:text-ink-2",
            )}
          >
            {on && (
              <motion.span
                layoutId={`seg-${id}`}
                className="absolute inset-0 rounded-[9px] bg-solid-3 shadow-[inset_0_1px_0_rgb(255_255_255/0.1),0_1px_2px_rgb(0_0_0/0.4)]"
                transition={spring}
              />
            )}
            <span className="relative z-10 inline-flex items-center gap-1.5">{o.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export function Toggle({
  checked,
  onChange,
  label,
  hint,
  disabled,
  ariaLabel,
}: {
  checked: boolean;
  onChange(v: boolean): void;
  label?: ReactNode;
  hint?: ReactNode;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  return (
    <label className={cx("flex cursor-pointer items-start justify-between gap-6", disabled && "pointer-events-none opacity-50")}>
      {(label || hint) && (
        <span className="min-w-0">
          {label && <span className="block text-sm font-semibold text-ink">{label}</span>}
          {hint && <span className="mt-0.5 block text-[12.5px] leading-snug text-ink-3">{hint}</span>}
        </span>
      )}
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel ?? (typeof label === "string" ? label : undefined)}
        onClick={() => onChange(!checked)}
        className={cx("relative mt-0.5 h-[24px] w-[42px] shrink-0 rounded-full transition-colors duration-200", checked ? "holo-bg" : "bg-panel-3")}
      >
        <motion.span
          className="absolute top-[3px] left-[3px] size-[18px] rounded-full bg-white shadow-md"
          animate={{ x: checked ? 18 : 0 }}
          transition={{ type: "spring", stiffness: 600, damping: 34 }}
        />
      </button>
    </label>
  );
}

export function Modal({
  open,
  onClose,
  title,
  children,
  width = 560,
  footer,
  label,
}: {
  open: boolean;
  onClose(): void;
  title?: ReactNode;
  children: ReactNode;
  width?: number;
  footer?: ReactNode;
  label?: string;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="fixed inset-0 z-50 flex items-center justify-center p-6"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
        >
          <motion.div className="absolute inset-0 bg-black/70" onClick={onClose} />
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label={label ?? (typeof title === "string" ? title : undefined)}
            className="raised relative flex max-h-[88vh] w-full flex-col overflow-hidden rounded-[22px]"
            style={{ maxWidth: width }}
            initial={{ y: 18, scale: 0.97, opacity: 0 }}
            animate={{ y: 0, scale: 1, opacity: 1 }}
            exit={{ y: 10, scale: 0.98, opacity: 0 }}
            transition={{ type: "spring", stiffness: 420, damping: 34 }}
          >
            {title && (
              <div className="flex items-center justify-between gap-4 px-6 pt-5 pb-3">
                <h2 className="min-w-0 truncate font-display text-lg font-semibold tracking-tight">{title}</h2>
                <IconButton label="Close" onClick={onClose}>
                  <X className="size-4" />
                </IconButton>
              </div>
            )}
            <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-5">{children}</div>
            {footer && <div className="flex items-center justify-end gap-2 border-t border-line bg-black/20 px-6 py-4">{footer}</div>}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** a progress bar; tone follows the torrent's state, a soft sheen runs while data is coming in */
export function Bar({ value, tone = "holo", moving, className }: { value: number; tone?: "holo" | "good" | "muted" | "bad" | "warn"; moving?: boolean; className?: string }) {
  const fill = {
    holo: "holo-bg",
    good: "bg-good",
    muted: "bg-ink-3/60",
    bad: "bg-bad",
    warn: "bg-warn",
  }[tone];
  return (
    <div className={cx("relative h-1.5 overflow-hidden rounded-full bg-panel-3", className)} role="progressbar" aria-valuenow={Math.round(value * 100)} aria-valuemin={0} aria-valuemax={100}>
      <div
        className={cx("absolute inset-y-0 left-0 rounded-full transition-[width] duration-500 ease-linear", fill)}
        style={{ width: `${Math.max(0, Math.min(100, value * 100))}%` }}
      />
      {moving && (
        <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-full" style={{ width: `${Math.max(0, Math.min(100, value * 100))}%` }}>
          <div className="animate-shimmer h-full w-1/2 bg-gradient-to-r from-transparent via-white/40 to-transparent" />
        </div>
      )}
    </div>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cx("size-4 animate-spin text-ink-3", className)} />;
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cx("skeleton rounded-lg", className)} />;
}

export function Kbd({ children }: { children: ReactNode }) {
  return <span className="kbd">{children}</span>;
}

export function Check({ checked, onChange, label, indeterminate }: { checked: boolean; onChange(v: boolean): void; label: string; indeterminate?: boolean }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={indeterminate ? "mixed" : checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={cx(
        "no-drag flex size-[18px] shrink-0 items-center justify-center rounded-[6px] border transition-colors duration-150",
        checked || indeterminate ? "holo-bg border-transparent text-on-holo" : "border-line-2 bg-black/30 hover:border-ink-3",
      )}
    >
      {indeterminate ? (
        <span className="h-[2px] w-2 rounded bg-on-holo" />
      ) : checked ? (
        <svg viewBox="0 0 12 12" className="size-3" aria-hidden>
          <path d="M2.5 6.5 5 9l4.5-6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : null}
    </button>
  );
}

export function Empty({ icon, title, text, action }: { icon: ReactNode; title: string; text?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
      <div className="mb-4 flex size-14 items-center justify-center rounded-2xl border border-line bg-panel-2 text-ink-2">{icon}</div>
      <div className="font-display text-base font-semibold">{title}</div>
      {text && <div className="mt-1.5 max-w-sm text-[13px] leading-relaxed text-ink-3">{text}</div>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}
