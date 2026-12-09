import { AnimatePresence, motion } from "motion/react";
import { ArrowDown, ArrowUp, CalendarClock, Download, Gauge, Link2, Minus, Plus, RefreshCw, RotateCw, Sprout, Wifi, WifiOff } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import type { LineProgress } from "@shared/api";
import { bytes, mbps, speed } from "@shared/format";
import { DAYS, EMPTY_WEEK, hoursOf, limitsNow, nextSwitch, paint } from "@shared/limits";
import { reachability } from "@shared/reach";
import type { AppInfo, Settings as S } from "@shared/types";
import { CapField, NumField } from "@/components/fields";
import { WeekGrid } from "@/components/WeekGrid";
import { useNow } from "@/lib/useNow";
import { Bar, Button, Segmented, Toggle, cx, softSpring } from "@/components/ui";
import { actions, useApp } from "@/store";

export function Settings() {
  const s = useApp((x) => x.settings);
  const [info, setInfo] = useState<AppInfo | null>(null);
  useEffect(() => void window.vt.app.info().then(setInfo), []);
  if (!s) return null;
  const set = (patch: Partial<S>) => void actions.setSettings(patch);
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="drag flex h-[64px] shrink-0 items-center pr-[150px] pl-8">
        <h1 className="font-display text-xl font-semibold tracking-tight">Settings</h1>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-8 pb-10">
        <div className="mx-auto flex max-w-[760px] flex-col gap-5">
          <Card title="Downloads">
            <Row label="Download folder" hint={s.downloadDir}>
              <Button
                size="sm"
                variant="line"
                onClick={async () => {
                  const f = await window.vt.dialog.pickFolder(s.downloadDir);
                  if (f) set({ downloadDir: f });
                }}
              >
                Change
              </Button>
            </Row>
            <Toggle checked={s.askOnAdd} onChange={(v) => set({ askOnAdd: v })} label="Ask which files and where" hint="Shows the file list before each download starts. Off: everything goes straight into the download folder." />
            <Toggle checked={s.notify} onChange={(v) => set({ notify: v })} label="Tell me when a download finishes" />
            <Toggle
              checked={s.autoUnpack}
              onChange={(v) => set({ autoUnpack: v })}
              label="Unpack archives when a download finishes"
              hint="ZIP, 7z and RAR files, parts too (.part1.rar, .r00, .001), into a folder named after the archive, right next to it. Locked ones ask for their password."
            />
            <Toggle
              checked={s.deleteArchives}
              onChange={(v) => set({ deleteArchives: v })}
              label="Move archives to the Recycle Bin after unpacking"
              hint="Only once the download stops seeding, so sharing never breaks. Resume it later and the archives come back first."
            />
            <Row label="Downloads at once" hint="The rest wait in a queue, so each one gets a real share of your line.">
              <Stepper value={s.maxActive} min={1} max={30} onChange={(v) => set({ maxActive: v })} />
            </Row>
          </Card>

          <SpeedCard s={s} set={set} />
          <ScheduleCard s={s} set={set} />
          <SeedingCard s={s} set={set} />
          <NetworkCard s={s} set={set} />

          <Card title="App">
            <Toggle checked={s.closeToTray} onChange={(v) => set({ closeToTray: v })} label="Keep downloading when the window is closed" hint="Vyse Torrent stays in the tray, next to the clock. Quit from its menu there." />
            <Row label="Open magnet links with Vyse Torrent" hint="Links on websites open here. To switch from another app, right-click a .torrent file › Open with › Choose another app.">
              <Button
                size="sm"
                variant="line"
                icon={<Link2 className="size-3.5" />}
                onClick={async () => {
                  const r = await window.vt.app.setHandler();
                  actions.toast(r.ok ? { title: "Magnet links now open here", tone: "good" } : { title: "Couldn't set it", body: r.error, tone: "bad" });
                }}
              >
                Use for magnet links
              </Button>
            </Row>
            <UpdatesRow />
            <div className="text-[12.5px] text-ink-3">
              Vyse Torrent {info?.version ?? ""}
              {info?.engine.state === "ready" ? ` · engine ${info.engine.version}, libtorrent ${info.engine.lt}` : ""}
            </div>
          </Card>
        </div>
      </div>
    </section>
  );
}

function ago(t: number | undefined, now: Date): string {
  if (!t) return "";
  const m = Math.floor((now.getTime() - t) / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ago`;
}

/** new versions come from GitHub by themselves; this says where that stands */
function UpdatesRow() {
  const u = useApp((x) => x.update);
  const now = useNow();
  if (!u) return null;
  const look = (label: string, busy = false) => (
    <Button size="sm" variant="line" busy={busy} icon={<RefreshCw className={cx("size-3.5", busy && "animate-spin")} />} onClick={() => window.vt.update.check()}>
      {label}
    </Button>
  );
  let hint: ReactNode;
  let side: ReactNode = null;
  switch (u.status) {
    case "off":
      hint = "Updates come with the installed app.";
      break;
    case "idle":
      hint = "Looks for a new version shortly after start and every 4 hours.";
      side = look("Look now");
      break;
    case "checking":
      hint = "Looking for a new version…";
      side = look("Looking", true);
      break;
    case "latest":
      hint = `You have the newest version${u.checkedAt ? ` · looked ${ago(u.checkedAt, now)}` : ""}.`;
      side = look("Look now");
      break;
    case "downloading":
      hint = (
        <span className="flex flex-col gap-2">
          <span>
            Getting {u.next}… {u.percent ?? 0}%
          </span>
          <Bar value={(u.percent ?? 0) / 100} className="w-56" />
        </span>
      );
      side = <Download className="mt-1 size-4 animate-pulse text-holo-1" />;
      break;
    case "ready":
      hint = `${u.next} is ready. It installs by itself once the app is in the tray with nothing downloading; downloads carry on after.`;
      side = (
        <Button size="sm" variant="holo" icon={<RotateCw className="size-3.5" />} onClick={() => window.vt.update.install()}>
          Restart now
        </Button>
      );
      break;
    case "error":
      hint = `Couldn't look for updates: ${u.error ?? "no answer"}`;
      side = look("Try again");
      break;
  }
  return (
    <Row label="Updates" hint={<span aria-live="polite">{hint}</span>}>
      {side}
    </Row>
  );
}

function Card({ title, icon, children }: { title: string; icon?: ReactNode; children: ReactNode }) {
  return (
    <motion.section initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={softSpring} className="card flex flex-col gap-5 p-6" aria-label={title}>
      <h2 className="flex items-center gap-2 font-display text-[15px] font-semibold">
        {icon}
        {title}
      </h2>
      {children}
    </motion.section>
  );
}

function Row({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-6">
      <div className="min-w-0">
        <div className="text-sm font-semibold">{label}</div>
        {hint && <div className="mt-0.5 text-[12.5px] leading-snug text-ink-3">{hint}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function Stepper({ value, min, max, onChange }: { value: number; min: number; max: number; onChange(v: number): void }) {
  return (
    <div className="flex items-center gap-1 rounded-xl border border-line bg-black/30 p-1">
      <button type="button" aria-label="Fewer" className="flex size-7 items-center justify-center rounded-lg hover:bg-panel-2" onClick={() => onChange(Math.max(min, value - 1))}>
        <Minus className="size-3.5" />
      </button>
      <span className="w-8 text-center font-display text-sm tabular-nums">{value}</span>
      <button type="button" aria-label="More" className="flex size-7 items-center justify-center rounded-lg hover:bg-panel-2" onClick={() => onChange(Math.min(max, value + 1))}>
        <Plus className="size-3.5" />
      </button>
    </div>
  );
}

function SpeedCard({ s, set }: { s: S; set(p: Partial<S>): void }) {
  const [p, setP] = useState<LineProgress | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => window.vt.line.onProgress(setP), []);
  const run = async () => {
    setBusy(true);
    setP({ phase: "down", rate: 0, pct: 0 });
    const r = await window.vt.line.test();
    setBusy(false);
    setP(null);
    if (!r.ok) actions.toast({ title: "The speed test didn't finish", body: r.error, tone: "bad" });
  };
  const cap = s.upLimit > 0 ? s.upLimit : s.autoTune && s.line ? Math.max(20 * 1024, Math.round(s.line.up * 0.8)) : 0;
  return (
    <Card title="Speed" icon={<Gauge className="size-4 text-holo-1" />}>
      <div className="rounded-2xl border border-line bg-black/20 p-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="text-sm font-semibold">Your internet line</div>
            <div className="mt-0.5 text-[12.5px] text-ink-3">
              {s.line ? `Measured ${new Date(s.line.at).toLocaleDateString()} · torrents pause for the 15 seconds it takes` : "Measure it once so Vyse Torrent can tune your upload. Takes about 15 seconds."}
            </div>
          </div>
          <Button size="sm" variant={s.line ? "line" : "primary"} icon={<RefreshCw className={cx("size-3.5", busy && "animate-spin")} />} busy={false} disabled={busy} onClick={() => void run()}>
            {busy ? "Measuring…" : s.line ? "Measure again" : "Measure my line"}
          </Button>
        </div>
        {(s.line || p) && (
          <div className="mt-4 grid grid-cols-2 gap-4">
            <LineNum icon={<ArrowDown className="size-3.5 text-holo-1" />} label="Download" value={p && p.phase === "down" ? p.rate : s.line?.down ?? 0} live={p?.phase === "down"} />
            <LineNum icon={<ArrowUp className="size-3.5 text-holo-4" />} label="Upload" value={p && p.phase === "up" ? p.rate : p?.phase === "down" ? 0 : s.line?.up ?? 0} live={p?.phase === "up"} />
          </div>
        )}
        {p && p.phase !== "done" && <Bar value={(p.phase === "down" ? p.pct / 2 : 50 + p.pct / 2) / 100} moving className="mt-4" />}
      </div>
      <Toggle
        checked={s.autoTune}
        onChange={(v) => set({ autoTune: v })}
        label="Tune upload for faster downloads"
        hint={
          s.upLimit > 0
            ? "Your own upload limit below is used instead."
            : s.line
              ? `Upload is held at ${speed(cap)} (80% of your line), so your downloads' replies are never stuck behind it.`
              : "Measure your line first; until then upload runs free."
        }
      />
      <div className="flex flex-wrap gap-6">
        <CapField label="Download limit" value={s.downLimit} onChange={(v) => set({ downLimit: v })} />
        <CapField label="Upload limit" value={s.upLimit} onChange={(v) => set({ upLimit: v })} />
      </div>
    </Card>
  );
}

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

/** "Tue 09:00", or just "09:00" when it is today */
function when(d: Date, now: Date): string {
  const t = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === now.toDateString() ? t : `${DAYS[(d.getDay() + 6) % 7].slice(0, 3)} ${t}`;
}

function capText(v: number): string {
  return v > 0 ? speed(v) : "no limit";
}

function ScheduleCard({ s, set }: { s: S; set(p: Partial<S>): void }) {
  const now = useNow();
  const l = limitsNow(s, now);
  const next = nextSwitch(s, now);
  const marked = [...s.week].filter((c) => c === "1").length;
  return (
    <Card title="Schedule" icon={<CalendarClock className="size-4 text-holo-1" />}>
      <Toggle
        checked={s.schedule}
        onChange={(v) => set({ schedule: v })}
        label="Use other limits at set times"
        hint="For example full speed at night and a gentle cap while you work or play. Mark the hours below."
      />
      <AnimatePresence initial={false}>
        {s.schedule && (
          <motion.div
            key="schedule"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={softSpring}
            className="-mx-1 overflow-hidden px-1"
          >
            <div className="flex flex-col gap-5 pt-1">
              <div className="flex flex-wrap items-end gap-6">
                <CapField label="Download limit in marked hours" value={s.altDown} onChange={(v) => set({ altDown: v })} className="w-48" />
                <CapField label="Upload limit in marked hours" value={s.altUp} onChange={(v) => set({ altUp: v })} className="w-48" />
              </div>
              <WeekGrid week={s.week} onChange={(week) => set({ week })} now={now} />
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="line" onClick={() => set({ week: paint(s.week, hoursOf(ALL_DAYS, 0, 8), true) })}>
                  Every night 00–08
                </Button>
                <Button size="sm" variant="line" onClick={() => set({ week: paint(s.week, hoursOf([0, 1, 2, 3, 4], 9, 18), true) })}>
                  Weekdays 09–18
                </Button>
                <Button size="sm" variant="ghost" disabled={!marked} onClick={() => set({ week: EMPTY_WEEK })}>
                  Clear
                </Button>
                <span className="ml-auto text-[12px] text-ink-3 tabular-nums">{marked} of 168 hours marked</span>
              </div>
              <div className={cx("rounded-2xl border px-4 py-3 text-[13px]", l.other ? "border-holo-1/30 bg-holo-1/5" : "border-line bg-black/20")} aria-live="polite">
                <div className="font-semibold">{l.other ? "Now: the limits for marked hours" : "Now: your normal limits"}</div>
                <div className="mt-0.5 text-[12.5px] text-ink-3">
                  Down {capText(l.down)} · up {l.tuned ? `${speed(l.up)} (tuned)` : capText(l.up)}
                  {next ? ` · switches ${when(next, now)}` : ""}
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </Card>
  );
}

function SeedingCard({ s, set }: { s: S; set(p: Partial<S>): void }) {
  return (
    <Card title="Seeding" icon={<Sprout className="size-4 text-good" />}>
      <Toggle
        checked={s.seedRatio > 0}
        onChange={(v) => set({ seedRatio: v ? 2 : 0 })}
        label="Stop seeding at a share ratio"
        hint="Ratio is what you uploaded divided by what you downloaded. 1.0 gives back as much as you took."
      />
      {s.seedRatio > 0 && (
        <div className="-mt-2 flex items-center gap-3 pl-0.5">
          <span className="text-[13px] text-ink-2">Stop at ratio</span>
          <NumField label="Ratio to stop at" value={s.seedRatio} min={0.1} max={100} step={0.1} onChange={(v) => set({ seedRatio: v })} />
        </div>
      )}
      <Toggle
        checked={s.seedHours > 0}
        onChange={(v) => set({ seedHours: v ? 24 : 0 })}
        label="Stop seeding after a while"
        hint="Counts the time each download has spent seeding."
      />
      {s.seedHours > 0 && (
        <div className="-mt-2 flex items-center gap-3 pl-0.5">
          <span className="text-[13px] text-ink-2">Stop after</span>
          <NumField label="Hours of seeding" value={s.seedHours} min={0.5} max={8760} step={0.5} suffix="hours" onChange={(v) => set({ seedHours: v })} />
        </div>
      )}
      <div className="text-[12.5px] leading-snug text-ink-3">
        A download that reaches its goal stops and moves to Done. Start it again by hand and it keeps seeding until you stop it.
      </div>
    </Card>
  );
}

function LineNum({ icon, label, value, live }: { icon: ReactNode; label: string; value: number; live?: boolean }) {
  return (
    <div>
      <div className="flex items-center gap-1.5 text-[11px] font-bold tracking-wide text-ink-3 uppercase">
        {icon}
        {label}
      </div>
      <div className={cx("mt-1 font-display text-2xl font-semibold tabular-nums", live && "holo-text")}>{mbps(value)}</div>
      <div className="text-[12px] text-ink-3 tabular-nums">{bytes(value)}/s</div>
    </div>
  );
}

function NetworkCard({ s, set }: { s: S; set(p: Partial<S>): void }) {
  const session = useApp((x) => x.session);
  const startedAt = useApp((x) => x.startedAt);
  const torrents = useApp((x) => x.torrents);
  const active = torrents.some((t) => t.state === "downloading" || t.state === "seeding" || t.state === "metadata");
  const reach = reachability(session, Date.now() - startedAt, active);
  const [port, setPort] = useState(String(s.port));
  useEffect(() => setPort(String(s.port)), [s.port]);
  const commitPort = () => {
    const n = Number(port);
    if (Number.isInteger(n) && n >= 1024 && n <= 65535) set({ port: n });
    else setPort(String(s.port));
  };
  return (
    <Card title="Network" icon={reach.state === "no" ? <WifiOff className="size-4 text-warn" /> : <Wifi className="size-4 text-good" />}>
      <div className={cx("rounded-2xl border px-4 py-3", reach.state === "no" ? "border-warn/30 bg-warn/5" : "border-line bg-black/20")}>
        <div className={cx("text-sm font-semibold", reach.state === "yes" ? "text-good" : reach.state === "no" ? "text-warn" : "text-ink-2")}>
          {reach.state === "yes" ? "Other peers can reach you" : reach.state === "no" ? "Other peers can't reach you" : "Checking whether peers can reach you"}
        </div>
        <div className="mt-1 text-[12.5px] leading-relaxed text-ink-3">{reach.why}</div>
        {reach.state === "no" && <div className="mt-1 text-[12.5px] leading-relaxed text-ink-2">{reach.fix}</div>}
        {session && (
          <div className="mt-2 text-[12px] text-ink-3 tabular-nums">
            Port {session.port} · {session.dhtNodes} DHT nodes · {session.peers} peers connected
          </div>
        )}
      </div>
      <Row label="Port" hint="Kept the same so your router remembers it. Change it only if another app uses it.">
        <div className="flex items-center gap-2">
          <input
            className="field h-9 w-24 text-center text-[13px] tabular-nums"
            value={port}
            aria-label="Port"
            onChange={(e) => setPort(e.target.value.replace(/\D/g, ""))}
            onBlur={commitPort}
            onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
          />
          <Button size="sm" variant="ghost" onClick={() => set({ port: 49160 + Math.floor(Math.random() * 15000) })}>
            New port
          </Button>
        </div>
      </Row>
      <Toggle
        checked={s.boostTrackers}
        onChange={(v) => set({ boostTrackers: v })}
        label="Tracker boost"
        hint="Adds a daily-checked list of working public trackers to public torrents, so they find more peers sooner. Private torrents are never touched."
      />
      <Row label="Encryption" hint="Prefer: hides BitTorrent from internet providers that slow it, and still talks to every peer.">
        <Segmented
          size="sm"
          label="Encryption"
          value={s.encryption}
          onChange={(v) => set({ encryption: v })}
          options={[
            { value: "prefer", label: "Prefer" },
            { value: "require", label: "Require" },
            { value: "off", label: "Off" },
          ]}
        />
      </Row>
    </Card>
  );
}
