import { AnimatePresence, motion } from "motion/react";
import { AlertTriangle, ArrowDown, ArrowUp, CalendarClock, CheckCircle2, Layers, PauseCircle, Settings as Gear, Wifi, WifiOff } from "lucide-react";
import { useMemo, type ReactNode } from "react";
import { speed } from "@shared/format";
import { limitsNow } from "@shared/limits";
import { useNow } from "@/lib/useNow";
import { reachability } from "@shared/reach";
import { actions, category, useApp, type Filter } from "@/store";
import { Mark } from "./Logo";
import { SpeedGraph } from "./SpeedGraph";
import { cx, spring } from "./ui";

const NAV: { key: Filter; label: string; icon: ReactNode }[] = [
  { key: "all", label: "All", icon: <Layers className="size-4" /> },
  { key: "downloading", label: "Downloading", icon: <ArrowDown className="size-4" /> },
  { key: "seeding", label: "Seeding", icon: <ArrowUp className="size-4" /> },
  { key: "done", label: "Done", icon: <CheckCircle2 className="size-4" /> },
  { key: "paused", label: "Paused", icon: <PauseCircle className="size-4" /> },
  { key: "problems", label: "Problems", icon: <AlertTriangle className="size-4" /> },
];

export function Sidebar() {
  const torrents = useApp((s) => s.torrents);
  const filter = useApp((s) => s.filter);
  const page = useApp((s) => s.page);
  const counts = useMemo(() => {
    const c: Record<Filter, number> = { all: torrents.length, downloading: 0, seeding: 0, done: 0, paused: 0, problems: 0 };
    for (const t of torrents) c[category(t)]++;
    return c;
  }, [torrents]);
  return (
    <aside className="flex w-[232px] shrink-0 flex-col border-r border-line bg-black/25">
      <div className="drag flex h-[64px] items-center gap-2.5 px-5 pt-1">
        <Mark size={28} />
        <div className="font-display text-[15px] font-semibold tracking-tight">
          Vyse <span className="holo-text">Torrent</span>
        </div>
      </div>
      <nav className="flex flex-col gap-0.5 px-3" aria-label="Downloads">
        {NAV.filter((n) => n.key !== "problems" || counts.problems > 0).map((n) => {
          const on = page === "downloads" && filter === n.key;
          return (
            <button
              type="button"
              key={n.key}
              onClick={() => actions.filter(n.key)}
              aria-current={on ? "page" : undefined}
              className={cx(
                "group relative flex h-9 items-center gap-3 rounded-xl px-3 text-[13.5px] font-semibold transition-colors duration-150",
                on ? "text-ink" : "text-ink-3 hover:bg-panel hover:text-ink-2",
                n.key === "problems" && !on && "text-bad/80",
              )}
            >
              {on && <motion.span layoutId="nav-on" className="absolute inset-0 rounded-xl border border-line bg-panel-2" transition={spring} />}
              <span className="relative z-10">{n.icon}</span>
              <span className="relative z-10 flex-1 text-left">{n.label}</span>
              <span className={cx("relative z-10 font-display text-xs tabular-nums", on ? "text-ink-2" : "text-ink-3")}>{counts[n.key] || ""}</span>
            </button>
          );
        })}
      </nav>
      <div className="flex-1" />
      <SpeedCard />
      <div className="px-3 pb-4">
        <button
          type="button"
          onClick={() => actions.go("settings")}
          aria-current={page === "settings" ? "page" : undefined}
          className={cx(
            "relative flex h-9 w-full items-center gap-3 rounded-xl px-3 text-[13.5px] font-semibold transition-colors duration-150",
            page === "settings" ? "text-ink" : "text-ink-3 hover:bg-panel hover:text-ink-2",
          )}
        >
          {page === "settings" && <motion.span layoutId="nav-on" className="absolute inset-0 rounded-xl border border-line bg-panel-2" transition={spring} />}
          <Gear className="relative z-10 size-4" />
          <span className="relative z-10">Settings</span>
        </button>
      </div>
    </aside>
  );
}

function SpeedCard() {
  const history = useApp((s) => s.history);
  const session = useApp((s) => s.session);
  const startedAt = useApp((s) => s.startedAt);
  const torrents = useApp((s) => s.torrents);
  const last = history[history.length - 1] ?? { down: 0, up: 0 };
  const active = torrents.some((t) => t.state === "downloading" || t.state === "seeding" || t.state === "metadata");
  const reach = reachability(session, Date.now() - startedAt, active);
  const settings = useApp((s) => s.settings);
  const now = useNow();
  const lim = settings ? limitsNow(settings, now) : null;
  return (
    <div className="mx-3 mb-3 overflow-hidden rounded-2xl border border-line bg-solid">
      <AnimatePresence initial={false}>
        {lim?.other && (
          <motion.button
            type="button"
            key="other"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            onClick={() => actions.go("settings")}
            title="The schedule in Settings uses the other limits now"
            className="flex w-full items-center gap-2 overflow-hidden border-b border-line bg-holo-1/5 px-3.5 text-left text-[11.5px] font-semibold text-holo-1"
          >
            <span className="flex items-center gap-2 py-2">
              <CalendarClock className="size-3.5" />
              Scheduled limits on
            </span>
          </motion.button>
        )}
      </AnimatePresence>
      <div className="grid grid-cols-2 gap-2 px-3.5 pt-3">
        <div>
          <div className="flex items-center gap-1 text-[11px] font-bold tracking-wide text-ink-3 uppercase">
            <ArrowDown className="size-3 text-holo-1" /> Down
          </div>
          <div className="mt-0.5 font-display text-[15px] font-semibold tabular-nums" data-testid="total-down">
            {speed(last.down)}
          </div>
        </div>
        <div>
          <div className="flex items-center gap-1 text-[11px] font-bold tracking-wide text-ink-3 uppercase">
            <ArrowUp className="size-3 text-holo-4" /> Up
          </div>
          <div className="mt-0.5 font-display text-[15px] font-semibold tabular-nums">{speed(last.up)}</div>
        </div>
      </div>
      <SpeedGraph samples={history} height={46} className="mt-1 w-full" />
      <button
        type="button"
        onClick={() => actions.go("settings")}
        title={reach.state === "no" ? reach.fix : reach.why}
        className="flex w-full items-center gap-2 border-t border-line px-3.5 py-2.5 text-left text-xs font-semibold transition-colors hover:bg-panel"
      >
        {reach.state === "yes" ? (
          <Wifi className="size-3.5 text-good" />
        ) : reach.state === "no" ? (
          <WifiOff className="size-3.5 text-warn" />
        ) : (
          <Wifi className="animate-pulse-soft size-3.5 text-ink-3" />
        )}
        <span className={cx(reach.state === "yes" ? "text-ink-2" : reach.state === "no" ? "text-warn" : "text-ink-3")}>
          {reach.state === "yes" ? "Reachable" : reach.state === "no" ? "Not reachable" : "Checking reach…"}
        </span>
        <span className="ml-auto text-ink-3 tabular-nums">{session ? `${session.dhtNodes} nodes` : ""}</span>
      </button>
    </div>
  );
}
