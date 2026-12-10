import { AnimatePresence, motion } from "motion/react";
import { AlertTriangle, ArrowDown, ArrowUp, Ban, Clock, FolderOpen, HardDrive, KeyRound, Magnet, PackageOpen, Pause, Play, Plus, Search, Trash2, Users } from "lucide-react";
import { memo, useEffect, useMemo } from "react";
import { unpackSummary, type UnpackSet, type UnpackSummary } from "@shared/archives";
import { speed } from "@shared/format";
import { spaceWords, type SpaceProblem } from "@shared/space";
import { cantStart } from "@shared/trouble";
import type { Torrent } from "@shared/types";
import { Details } from "@/components/Details";
import { Bar, Button, Empty, IconButton, cx, softSpring } from "@/components/ui";
import { STATE_LABEL, fraction, progressLine, tone } from "@/lib/look";
import { actions, category, useApp, type Filter } from "@/store";

const TITLES: Record<Filter, string> = {
  all: "All downloads",
  downloading: "Downloading",
  seeding: "Seeding",
  done: "Done",
  paused: "Paused",
  problems: "Problems",
};

export function Downloads() {
  const torrents = useApp((s) => s.torrents);
  const filter = useApp((s) => s.filter);
  const search = useApp((s) => s.search);
  const selected = useApp((s) => s.selected);
  const engine = useApp((s) => s.engine);

  const list = useMemo(() => {
    const q = search.trim().toLowerCase();
    return torrents
      .filter((t) => filter === "all" || category(t) === filter)
      .filter((t) => !q || t.name.toLowerCase().includes(q))
      .sort((a, b) => b.added - a.added || a.name.localeCompare(b.name));
  }, [torrents, filter, search]);

  // Space pauses or resumes the chosen torrent, Delete removes it
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (target.closest("input, textarea, [role=dialog]")) return;
      const t = useApp.getState().torrents.find((x) => x.id === useApp.getState().selected);
      if (!t) return;
      if (e.key === "Delete") {
        e.preventDefault();
        actions.askRemove([t.id]);
      } else if (e.key === " ") {
        e.preventDefault();
        void toggle(t);
      } else if (e.key === "Escape") actions.select(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <section className="@container flex min-h-0 min-w-0 flex-1 flex-col">
        {/* the window buttons sit over the top right, unless the details panel is there */}
        <header className={cx("drag flex h-[64px] shrink-0 items-center gap-3 pl-6", selected ? "pr-4" : "pr-[150px]")}>
          <h1 className="font-display text-xl font-semibold tracking-tight whitespace-nowrap">{TITLES[filter]}</h1>
          <span className="font-display text-sm text-ink-3 tabular-nums">{list.length || ""}</span>
          <div className="flex-1" />
          <label className="no-drag relative flex items-center">
            <Search className="pointer-events-none absolute left-3 size-4 text-ink-3" />
            <input
              className="field h-9 w-40 rounded-full pl-9 text-[13px] transition-[width] duration-200 focus:w-56 @min-[860px]:w-56"
              placeholder="Search downloads"
              value={search}
              onChange={(e) => useApp.setState({ search: e.target.value })}
            />
          </label>
          <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => actions.add(null)}>
            Add torrent
          </Button>
        </header>
        {engine.state !== "ready" && <EngineBanner />}
        <div className="scroll-fade min-h-0 flex-1 overflow-y-auto px-4 pb-6">
          {torrents.length === 0 ? (
            <Welcome />
          ) : list.length === 0 ? (
            <Empty icon={<Search className="size-6" />} title="Nothing here" text={search ? "No download matches your search." : "No downloads in this list right now."} />
          ) : (
            <ul className="flex flex-col gap-1.5 pt-1" aria-label="Downloads">
              <AnimatePresence initial={false}>
                {list.map((t) => (
                  <Row key={t.id} t={t} selected={t.id === selected} />
                ))}
              </AnimatePresence>
            </ul>
          )}
        </div>
      </section>
      <AnimatePresence>{selected && <Details key="details" id={selected} />}</AnimatePresence>
    </div>
  );
}

async function toggle(t: Torrent): Promise<void> {
  const paused = t.state === "paused" || t.state === "stopped";
  const r = paused ? await window.vt.torrents.resume([t.id]) : await window.vt.torrents.pause([t.id]);
  if (!r.ok) actions.toast({ title: "Couldn't do that", body: r.error, tone: "bad" });
}

const Row = memo(function Row({ t, selected }: { t: Torrent; selected: boolean }) {
  const paused = t.state === "paused" || t.state === "stopped";
  const moving = t.state === "downloading" && t.down > 0;
  const sets = useApp((s) => s.unpack[t.id]);
  const room = useApp((s) => s.space[t.id]);
  const u = unpackSummary(sets);
  const unpacking = u?.label === "Unpacking";
  const stuck = cantStart(t);
  return (
    <motion.li
      layout="position"
      initial={{ opacity: 0, y: 8, scale: 0.99 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, x: -24, transition: { duration: 0.18 } }}
      transition={softSpring}
      data-id={t.id}
      aria-label={t.name}
      aria-selected={selected}
      onClick={() => actions.select(selected ? null : t.id)}
      onDoubleClick={() => t.complete && void window.vt.shell.open(t.path)}
      className={cx(
        "group relative cursor-pointer rounded-2xl border px-4 py-3 transition-[background-color,border-color] duration-150",
        selected ? "border-line-2 bg-panel-2" : "border-transparent hover:border-line hover:bg-panel",
      )}
    >
      <div className="flex items-center gap-4">
        <StateDot t={t} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <div className="truncate text-[14px] font-semibold" title={t.name}>
              {t.name}
            </div>
            {t.private && <span className="rounded-md border border-line px-1.5 text-[10px] font-bold tracking-wide text-ink-3 uppercase">Private</span>}
          </div>
          <Bar value={unpacking ? (u.percent ?? 0) : fraction(t)} tone={unpacking ? "holo" : tone(t)} moving={moving || unpacking} className="mt-2" />
          <div className="mt-1.5 flex items-center gap-2 text-[12px] text-ink-3">
            {unpacking ? (
              <>
                <span className="flex items-center gap-1 font-semibold text-holo-1">
                  <PackageOpen className="size-3.5" />
                  Unpacking
                </span>
                <span className="truncate tabular-nums">{u.detail}</span>
              </>
            ) : (
              <>
                <span className={cx("shrink-0 font-semibold", t.state === "error" ? "text-bad" : t.state === "pending" ? "text-warn" : "text-ink-2")}>{STATE_LABEL[t.state]}</span>
                <AnimatePresence initial={false}>
                  {stuck && <StuckChip key="stuck" t={t} why={stuck.title} />}
                  {room && <SpaceChip key={`space-${room.kind}`} t={t} p={room} />}
                  {u && <UnpackChip key={u.label} id={t.id} u={u} sets={sets} />}
                </AnimatePresence>
                <span className="truncate">{progressLine(t)}</span>
              </>
            )}
          </div>
        </div>
        {/* the columns step down as the list gets narrower (the details panel takes room) */}
        <div className="hidden shrink-0 items-center gap-3 text-[12.5px] tabular-nums @min-[520px]:flex">
          <Stat className="w-[84px]" icon={<ArrowDown className="size-3.5 text-holo-1" />} value={t.down > 0 ? speed(t.down) : "—"} label="Download speed" />
          <Stat className="hidden w-[84px] @min-[700px]:flex" icon={<ArrowUp className="size-3.5 text-holo-4" />} value={t.up > 0 ? speed(t.up) : "—"} label="Upload speed" />
          <Stat className="hidden w-[46px] @min-[700px]:flex" icon={<Users className="size-3.5 text-ink-3" />} value={`${t.seeds + t.peers}`} label={`${t.seeds} seeds and ${t.peers} peers connected`} />
        </div>
        <div className="flex shrink-0 items-center gap-0.5 opacity-60 transition-opacity group-hover:opacity-100" onClick={(e) => e.stopPropagation()}>
          {t.state === "pending" ? (
            <Button size="sm" variant="line" onClick={() => actions.add(`pending:${t.id}`)}>
              Choose files
            </Button>
          ) : (
            <IconButton label={paused ? "Resume" : "Pause"} onClick={() => void toggle(t)}>
              {paused ? <Play className="size-4" /> : <Pause className="size-4" />}
            </IconButton>
          )}
          <IconButton label="Show in folder" onClick={() => window.vt.shell.reveal(joinPath(t.path, t.name))}>
            <FolderOpen className="size-4" />
          </IconButton>
          <IconButton label="Remove" onClick={() => actions.askRemove([t.id])}>
            <Trash2 className="size-4" />
          </IconButton>
        </div>
      </div>
    </motion.li>
  );
});

const CHIP = {
  good: { cls: "border-good/25 bg-good/10 text-good", icon: <FolderOpen className="size-3" /> },
  warn: { cls: "border-warn/30 bg-warn/10 text-warn", icon: <KeyRound className="size-3" /> },
  bad: { cls: "border-bad/30 bg-bad/10 text-bad", icon: <AlertTriangle className="size-3" /> },
  muted: { cls: "border-line text-ink-3", icon: <Clock className="size-3" /> },
  holo: { cls: "border-line text-holo-1", icon: <PackageOpen className="size-3" /> },
};

/** every source turned it away: opens its details, which say what each one said */
function StuckChip({ t, why }: { t: Torrent; why: string }) {
  return (
    <motion.button
      type="button"
      initial={{ opacity: 0, scale: 0.85 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.85 }}
      transition={softSpring}
      onClick={(e) => {
        e.stopPropagation();
        actions.select(t.id);
      }}
      title={why}
      aria-label={`Can't start: ${why}`}
      className={cx("flex shrink-0 items-center gap-1 rounded-full border px-2 py-px text-[11px] font-semibold transition-colors hover:brightness-125", CHIP.bad.cls)}
    >
      <Ban className="size-3" />
      Can't start
    </motion.button>
  );
}

/** the drive is short of room for this download, or for unpacking it: opens its details */
function SpaceChip({ t, p }: { t: Torrent; p: SpaceProblem }) {
  const w = spaceWords(p, t.name);
  const look = p.kind === "download" ? CHIP.bad : { ...CHIP.warn, icon: <HardDrive className="size-3" /> };
  return (
    <motion.button
      type="button"
      initial={{ opacity: 0, scale: 0.85 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.85 }}
      transition={softSpring}
      onClick={(e) => {
        e.stopPropagation();
        actions.select(t.id);
      }}
      title={w.body}
      aria-label={`${w.label}: ${w.body}`}
      className={cx("flex shrink-0 items-center gap-1 rounded-full border px-2 py-px text-[11px] font-semibold transition-colors hover:brightness-125", look.cls)}
    >
      {look.icon}
      {w.label}
    </motion.button>
  );
}

/** what unpacking did, as a small button: open the folder, give the password, or see why */
function UnpackChip({ id, u, sets }: { id: string; u: UnpackSummary; sets: UnpackSet[] | undefined }) {
  const look = u.label === "Parts missing" ? { ...CHIP.warn, icon: <AlertTriangle className="size-3" /> } : CHIP[u.tone];
  const act = () => {
    if (u.action === "open") {
      const done = (sets ?? []).filter((s) => s.state === "done" && s.target);
      if (done.length === 1) void window.vt.shell.open(done[0].target!);
      else actions.select(id);
    } else if (u.action === "password") actions.askPassword(id);
    else actions.select(id);
  };
  return (
    <motion.button
      type="button"
      initial={{ opacity: 0, scale: 0.85 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.85 }}
      transition={softSpring}
      onClick={(e) => {
        e.stopPropagation();
        act();
      }}
      title={u.detail}
      aria-label={`${u.label}: ${u.detail}`}
      className={cx("flex shrink-0 items-center gap-1 rounded-full border px-2 py-px text-[11px] font-semibold transition-colors hover:brightness-125", look.cls)}
    >
      {look.icon}
      {u.label}
    </motion.button>
  );
}

export function joinPath(dir: string, name: string): string {
  return dir.endsWith("\\") || dir.endsWith("/") ? dir + name : `${dir}\\${name}`;
}

function Stat({ icon, value, label, className }: { icon: React.ReactNode; value: string; label: string; className?: string }) {
  return (
    <div className={cx("flex items-center gap-1.5 truncate", className)} title={label}>
      {icon}
      <span className="truncate text-ink-2">{value}</span>
    </div>
  );
}

function StateDot({ t }: { t: Torrent }) {
  const c = tone(t);
  const color = { holo: "bg-holo-2", good: "bg-good", muted: "bg-ink-3", bad: "bg-bad", warn: "bg-warn" }[c];
  const live = t.state === "downloading" && t.down > 0;
  return (
    <span className="relative flex size-2.5 shrink-0" aria-hidden>
      {live && <span className="absolute inset-0 animate-ping rounded-full bg-holo-1/60" />}
      <span className={cx("relative size-2.5 rounded-full", color)} />
    </span>
  );
}

function EngineBanner() {
  const engine = useApp((s) => s.engine);
  const text =
    engine.state === "starting"
      ? "Starting the download engine…"
      : engine.state === "restarting"
        ? "The download engine stopped and is starting again. Your downloads carry on where they were."
        : engine.state === "failed"
          ? engine.reason
          : "";
  if (!text) return null;
  return (
    <div className={cx("mx-6 mb-2 rounded-xl border px-4 py-2.5 text-[13px]", engine.state === "failed" ? "border-bad/30 bg-bad/10 text-bad" : "border-line bg-panel text-ink-2")}>
      {text}
    </div>
  );
}

function Welcome() {
  return (
    <div className="flex h-full min-h-[420px] items-center justify-center p-6">
      <motion.div
        initial={{ opacity: 0, y: 14 }}
        animate={{ opacity: 1, y: 0 }}
        transition={softSpring}
        className="holo-ring relative flex w-full max-w-xl flex-col items-center rounded-[28px] bg-solid px-10 py-14 text-center"
      >
        <div className="relative mb-6">
          <div className="holo-bg absolute -inset-6 rounded-full opacity-25 blur-2xl" />
          <div className="relative flex size-16 items-center justify-center rounded-2xl border border-line-2 bg-solid-2">
            <Magnet className="size-7 text-holo-1" />
          </div>
        </div>
        <h2 className="font-display text-2xl font-semibold tracking-tight">Drop a torrent here</h2>
        <p className="mt-2 max-w-sm text-[14px] leading-relaxed text-ink-3">
          Drag in a <b className="text-ink-2">.torrent</b> file, paste a magnet link with <span className="kbd">Ctrl</span> <span className="kbd">V</span>, or add one below.
        </p>
        <div className="mt-7 flex gap-2">
          <Button variant="primary" size="lg" icon={<Plus className="size-4" />} onClick={() => actions.add(null)}>
            Add torrent
          </Button>
        </div>
      </motion.div>
    </div>
  );
}
