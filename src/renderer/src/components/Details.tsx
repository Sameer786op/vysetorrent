import { motion } from "motion/react";
import { AlertTriangle, ArrowDown, ArrowUp, Ban, Copy, FileUp, Link2Off, FolderOpen, Gauge, HardDrive, KeyRound, Layers, PackageOpen, RefreshCw, RotateCcw, ShieldCheck, Sparkles, X } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { canUnpackInPlace, type UnpackSet } from "@shared/archives";
import { bytes, duration, percent, ratio, speed } from "@shared/format";
import { spaceWords } from "@shared/space";
import { cantStart, deadLinks } from "@shared/trouble";
import type { Peer, Torrent, TorrentFile, Tracker } from "@shared/types";
import { STATE_LABEL, fraction, tone } from "@/lib/look";
import { joinPath } from "@/pages/Downloads";
import { actions, useApp } from "@/store";
import { CapField } from "./fields";
import { SpeedGraph } from "./SpeedGraph";
import { Bar, Button, Check, IconButton, Segmented, Spinner, cx } from "./ui";

type Tab = "overview" | "files" | "peers" | "trackers";

export function Details({ id }: { id: string }) {
  const t = useApp((s) => s.torrents.find((x) => x.id === id));
  const samples = useApp((s) => s.per[id]);
  const [tab, setTab] = useState<Tab>("overview");
  if (!t) return null;
  return (
    <motion.aside
      initial={{ x: 40, opacity: 0 }}
      animate={{ x: 0, opacity: 1 }}
      exit={{ x: 40, opacity: 0, transition: { duration: 0.16 } }}
      transition={{ type: "spring", stiffness: 380, damping: 36 }}
      className="flex w-[420px] shrink-0 flex-col border-l border-line bg-solid"
      aria-label="Details"
    >
      <div className="drag flex h-[64px] shrink-0 items-start gap-2 pt-3 pr-[150px] pl-5">
        <div className="min-w-0 flex-1 pt-1">
          <div className="text-[11px] font-bold tracking-wide text-ink-3 uppercase">{STATE_LABEL[t.state]}</div>
        </div>
      </div>
      <div className="-mt-6 flex items-start gap-2 px-5">
        <h2 className="min-w-0 flex-1 font-display text-[17px] leading-snug font-semibold tracking-tight break-words" title={t.name}>
          {t.name}
        </h2>
        <IconButton label="Close details" onClick={() => actions.select(null)}>
          <X className="size-4" />
        </IconButton>
      </div>
      <div className="px-5 pt-3">
        <Segmented
          size="sm"
          label="Details"
          className="w-full"
          value={tab}
          onChange={setTab}
          options={[
            { value: "overview", label: "Overview" },
            { value: "files", label: "Files" },
            { value: "peers", label: "Peers" },
            { value: "trackers", label: "Trackers" },
          ]}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-4 pb-6">
        {tab === "overview" && <Overview t={t} samples={samples ?? []} />}
        {tab === "files" && <Files t={t} />}
        {tab === "peers" && <Peers t={t} />}
        {tab === "trackers" && <Trackers t={t} />}
      </div>
    </motion.aside>
  );
}

/** caps for this download only; the app-wide limits still apply on top */
function OwnLimits({ t }: { t: Torrent }) {
  const set = (lim: { down?: number; up?: number }) =>
    void window.vt.torrents.limits([t.id], lim).then((r) => {
      if (!r.ok) actions.toast({ title: "Couldn't set the limit", body: r.error, tone: "bad" });
    });
  const own = t.downLimit > 0 || t.upLimit > 0;
  return (
    <section aria-label="Speed limits for this download" className="rounded-2xl border border-line p-3">
      <div className="flex items-center gap-1.5 pl-1 text-[11px] font-bold tracking-wide text-ink-3 uppercase">
        <Gauge className={cx("size-3.5", own ? "text-holo-1" : "text-ink-3")} />
        Speed limits for this download
      </div>
      <div className="mt-2.5 flex flex-wrap gap-3 px-1">
        <CapField label="Download" value={Math.max(0, t.downLimit)} onChange={(v) => set({ down: v })} className="w-[150px]" />
        <CapField label="Upload" value={Math.max(0, t.upLimit)} onChange={(v) => set({ up: v })} className="w-[150px]" />
      </div>
      <div className="mt-2 px-1 text-[12px] leading-snug text-ink-3">Only this one. The limits in Settings still apply to everything together.</div>
    </section>
  );
}

/** the archives found in the download and how unpacking them went */
function Archives({ t }: { t: Torrent }) {
  const sets = useApp((s) => s.unpack[t.id]);
  const [looking, setLooking] = useState(false);
  if (!t.complete && !sets?.length) return null;
  const look = async () => {
    setLooking(true);
    const r = await window.vt.unpack.check(t.id);
    setLooking(false);
    if (r.ok && !r.sets) actions.toast({ title: "No archives in this download", body: "Only ZIP, 7z and RAR files (and their parts) are unpacked.", tone: "info" });
  };
  return (
    <section aria-label="Archives" className="rounded-2xl border border-line p-3">
      <div className="flex items-center justify-between gap-2 pl-1">
        <div className="text-[11px] font-bold tracking-wide text-ink-3 uppercase">Archives</div>
        <Button size="sm" variant="ghost" busy={looking} icon={<PackageOpen className="size-3.5" />} onClick={() => void look()}>
          {sets?.length ? "Look again" : "Unpack archives"}
        </Button>
      </div>
      {!sets?.length ? (
        <div className="px-1 pt-1 text-[12.5px] leading-relaxed text-ink-3">ZIP, 7z and RAR files in this download (parts too) unpack into a folder next to them.</div>
      ) : (
        <ul className="mt-2 flex flex-col gap-1.5">
          {sets.map((s) => (
            <ArchiveRow key={s.key} id={t.id} s={s} />
          ))}
        </ul>
      )}
    </section>
  );
}

const ARCHIVE_TONE: Record<UnpackSet["state"], string> = {
  waiting: "text-ink-3",
  unpacking: "text-holo-1",
  done: "text-good",
  password: "text-warn",
  failed: "text-bad",
  missing: "text-warn",
  skipped: "text-ink-3",
};

function ArchiveRow({ id, s }: { id: string; s: UnpackSet }) {
  const text = {
    waiting: "Waiting its turn",
    unpacking: `${s.inPlace ? "Unpacking in place" : "Unpacking"} · ${Math.floor(s.percent)}%`,
    done: s.inPlace ? "Unpacked in place · the zip was used up" : s.trashed ? "Unpacked · the archive went to the Recycle Bin" : "Unpacked",
    password: s.wrongPassword ? "That password didn't work" : "Locked with a password",
    failed: s.error || "Couldn't unpack it",
    missing: s.error || "Parts are missing",
    skipped: s.error || "Skipped",
  }[s.state];
  return (
    <li className="rounded-xl bg-black/20 px-3 py-2" aria-label={`Archive ${s.name}`}>
      <div className="flex items-center gap-2.5">
        <PackageOpen className={cx("size-4 shrink-0", ARCHIVE_TONE[s.state])} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold" title={s.first}>
            {s.name}
          </div>
          <div className={cx("text-[12px] leading-snug", ARCHIVE_TONE[s.state])}>
            {text}
            <span className="text-ink-3">
              {s.parts.length > 1 ? ` · ${s.parts.length} parts` : ""} · {bytes(s.size)}
            </span>
          </div>
        </div>
        {s.state === "done" && s.target && (
          <IconButton label="Open the unpacked folder" onClick={() => void window.vt.shell.open(s.target!)}>
            <FolderOpen className="size-4" />
          </IconButton>
        )}
        {s.state === "password" && (
          <Button size="sm" variant="line" icon={<KeyRound className="size-3.5" />} onClick={() => actions.askPassword(id, s.key)}>
            Password
          </Button>
        )}
        {s.state === "failed" && s.noRoom && canUnpackInPlace(s) && !s.inPlace && (
          <Button size="sm" variant="line" icon={<Layers className="size-3.5" />} onClick={() => void window.vt.inPlace.set(id, true)} title={IN_PLACE_HOW}>
            Unpack in place
          </Button>
        )}
        {(s.state === "failed" || s.state === "missing" || s.state === "skipped" || (s.state === "done" && !s.inPlace)) && (
          <IconButton label={s.state === "done" ? "Unpack again" : "Try again"} onClick={() => void window.vt.unpack.again(id, s.key)}>
            <RotateCcw className="size-4" />
          </IconButton>
        )}
        {(s.state === "waiting" || s.state === "unpacking") && (
          <IconButton label="Stop unpacking" onClick={() => void window.vt.unpack.skip(id, s.key)}>
            <X className="size-4" />
          </IconButton>
        )}
      </div>
      {s.state === "unpacking" && <Bar value={s.percent / 100} tone="holo" moving className="mt-2" />}
    </li>
  );
}

/** the drive is short of room for this download, or for unpacking it afterwards */
/** every source turned the download away: what each said, and what to do */
function CantStartNotice({ t }: { t: Torrent }) {
  const c = cantStart(t);
  if (!c) return null;
  return (
    <motion.section
      initial={{ opacity: 0, y: -6 }}
      animate={{ opacity: 1, y: 0 }}
      aria-label="Can't start"
      className="flex gap-3 rounded-2xl border border-bad/30 bg-bad/8 p-3.5"
    >
      <Ban className="mt-0.5 size-4 shrink-0 text-bad" />
      <div className="min-w-0">
        <div className="text-[13.5px] font-semibold text-bad">{c.title}</div>
        <ul className="mt-1.5 flex flex-col gap-1" aria-label="What its sources said">
          {c.lines.map((l) => (
            <li key={l} className="text-[12.5px] leading-snug break-words text-ink">
              {l}
            </li>
          ))}
        </ul>
        <div className="mt-1.5 text-[12.5px] leading-snug text-ink-2">{c.body}</div>
        {c.fresh && (
          <Button className="mt-2.5" size="sm" variant="line" icon={<FileUp className="size-3.5" />} onClick={() => void pickFresh()}>
            Choose a fresh .torrent
          </Button>
        )}
      </div>
    </motion.section>
  );
}

/** a fresh .torrent for the same download goes through the Add window, which offers its new links */
async function pickFresh(): Promise<void> {
  for (const p of await window.vt.dialog.pickTorrent()) actions.add(p);
}

/** it downloads from people, but its web link (often a site's fast direct one) stopped working */
function DeadLinkNotice({ t }: { t: Torrent }) {
  const d = deadLinks(t);
  if (!d) return null;
  return (
    <motion.section
      initial={{ opacity: 0, y: -6 }}
      animate={{ opacity: 1, y: 0 }}
      aria-label="Web link"
      className="flex gap-3 rounded-2xl border border-warn/30 bg-warn/8 p-3.5"
    >
      <Link2Off className="mt-0.5 size-4 shrink-0 text-warn" />
      <div className="min-w-0">
        <div className="text-[13.5px] font-semibold text-warn">{d.title}</div>
        <ul className="mt-1.5 flex flex-col gap-1">
          {d.lines.map((l) => (
            <li key={l} className="text-[12.5px] leading-snug break-words text-ink">
              {l}
            </li>
          ))}
        </ul>
        <div className="mt-1.5 text-[12.5px] leading-snug text-ink-2">{d.body}</div>
        <Button className="mt-2.5" size="sm" variant="line" icon={<FileUp className="size-3.5" />} onClick={() => void pickFresh()}>
          Choose a fresh .torrent
        </Button>
      </div>
    </motion.section>
  );
}

function RoomNotice({ t }: { t: Torrent }) {
  const p = useApp((s) => s.space[t.id]);
  if (!p) return null;
  const w = spaceWords(p, t.name);
  const bad = p.kind === "download";
  return (
    <motion.section
      initial={{ opacity: 0, y: -6 }}
      animate={{ opacity: 1, y: 0 }}
      aria-label="Room on the drive"
      className={cx("flex gap-3 rounded-2xl border p-3.5", bad ? "border-bad/30 bg-bad/8" : "border-warn/30 bg-warn/8")}
    >
      {bad ? <AlertTriangle className="mt-0.5 size-4 shrink-0 text-bad" /> : <HardDrive className="mt-0.5 size-4 shrink-0 text-warn" />}
      <div className="min-w-0">
        <div className={cx("text-[13.5px] font-semibold", bad ? "text-bad" : "text-warn")}>{w.title}</div>
        <div className="mt-1 text-[12.5px] leading-snug text-ink-2">{w.body}</div>
        {p.kind === "unpack" && p.zip && (
          <>
            <div className="mt-2 text-[12px] leading-snug text-ink-3">{IN_PLACE_HOW}</div>
            <Button className="mt-2.5" size="sm" variant="line" icon={<Layers className="size-3.5" />} onClick={() => void window.vt.inPlace.set(t.id, true)}>
              Unpack in place instead
            </Button>
          </>
        )}
      </div>
    </motion.section>
  );
}

const IN_PLACE_HOW =
  "In place, the files come out a batch at a time and the zip is cut short behind each batch, so it needs only a little extra room. The zip is used up, so this download stops sharing once it's unpacked.";

/** the user chose to unpack this download's zip in place */
function InPlaceNotice({ t }: { t: Torrent }) {
  const on = useApp((s) => s.inPlace.includes(t.id));
  const sets = useApp((s) => s.unpack[t.id]);
  if (!on || sets?.some((s) => s.state === "done" || s.state === "unpacking")) return null;
  return (
    <motion.section
      initial={{ opacity: 0, y: -6 }}
      animate={{ opacity: 1, y: 0 }}
      aria-label="Unpacking in place"
      className="flex gap-3 rounded-2xl border border-holo-1/30 bg-holo-1/5 p-3.5"
    >
      <Layers className="mt-0.5 size-4 shrink-0 text-holo-1" />
      <div className="min-w-0 flex-1">
        <div className="text-[13.5px] font-semibold text-ink">It unpacks in place</div>
        <div className="mt-1 text-[12.5px] leading-snug text-ink-2">
          {t.complete ? "There wasn't room to unpack it next to the zip, so the zip is used up as its files come out." : "When it finishes and there's no room to unpack it next to the zip, the zip is used up as its files come out. If there's room by then, it unpacks the usual way and keeps sharing."}
        </div>
        <Button className="mt-2.5" size="sm" variant="ghost" onClick={() => void window.vt.inPlace.set(t.id, false)}>
          Don't unpack in place
        </Button>
      </div>
    </motion.section>
  );
}

function Overview({ t, samples }: { t: Torrent; samples: { down: number; up: number }[] }) {
  const f = fraction(t);
  return (
    <div className="flex flex-col gap-4">
      <CantStartNotice t={t} />
      <DeadLinkNotice t={t} />
      <RoomNotice t={t} />
      <InPlaceNotice t={t} />
      <div className="rounded-2xl border border-line bg-black/20 p-4">
        <div className="flex items-end justify-between">
          <div className="font-display text-3xl font-semibold tabular-nums">{percent(f)}</div>
          <div className="text-right text-[12.5px] text-ink-3 tabular-nums">
            {bytes(t.done)} of {bytes(t.size)}
          </div>
        </div>
        <Bar value={f} tone={tone(t)} moving={t.state === "downloading" && t.down > 0} className="mt-3" />
        <div className="mt-4 flex items-center gap-4 text-[13px] tabular-nums">
          <span className="flex items-center gap-1.5">
            <ArrowDown className="size-3.5 text-holo-1" />
            {speed(t.down)}
          </span>
          <span className="flex items-center gap-1.5">
            <ArrowUp className="size-3.5 text-holo-4" />
            {speed(t.up)}
          </span>
        </div>
        <SpeedGraph samples={samples} height={84} grid className="mt-2 w-full" />
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-[13px]">
        <Item label="Seeds">
          {t.seeds} connected{t.seedsTotal > 0 ? ` of ${t.seedsTotal}` : ""}
        </Item>
        <Item label="Peers">
          {t.peers} connected{t.peersTotal > 0 ? ` of ${t.peersTotal}` : ""}
        </Item>
        <Item label="Downloaded">{bytes(t.downloaded)}</Item>
        <Item label="Uploaded">
          {bytes(t.uploaded)} · ratio {ratio(t.uploaded, Math.max(t.downloaded, t.complete ? t.size : 0))}
        </Item>
        <Item label="Availability">{!t.complete && t.availability >= 0 ? `${t.availability.toFixed(2)} copies` : "—"}</Item>
        <Item label="Size">
          {bytes(t.total)} · {t.files} {t.files === 1 ? "file" : "files"}
        </Item>
        <Item label="Added">{t.added ? new Date(t.added * 1000).toLocaleString() : "—"}</Item>
        <Item label="Finished">{t.completed ? new Date(t.completed * 1000).toLocaleString() : "—"}</Item>
        {t.seedTime > 0 && <Item label="Seeding for">{duration(t.seedTime)}</Item>}
        {t.private && (
          <Item label="Private">
            <span className="flex items-center gap-1">
              <ShieldCheck className="size-3.5 text-good" /> Own tracker only
            </span>
          </Item>
        )}
      </dl>
      <Archives t={t} />
      <OwnLimits t={t} />
      <div className="rounded-xl border border-line px-3 py-2.5 text-[12.5px]">
        <div className="text-[11px] font-bold tracking-wide text-ink-3 uppercase">Saved in</div>
        <div className="mt-0.5 truncate text-ink-2" title={t.path}>
          {t.path}
        </div>
      </div>
      {t.error && <div className="rounded-xl border border-bad/30 bg-bad/10 px-3 py-2.5 text-[13px] text-bad">{t.error}</div>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" icon={<FolderOpen className="size-3.5" />} onClick={() => window.vt.shell.reveal(joinPath(t.path, t.name))}>
          Show in folder
        </Button>
        <Button size="sm" icon={<Sparkles className="size-3.5" />} onClick={() => void window.vt.torrents.reannounce([t.id]).then(() => actions.toast({ title: "Asking trackers and the DHT for more peers", tone: "info" }))}>
          Find more peers now
        </Button>
        <Button size="sm" icon={<RefreshCw className="size-3.5" />} onClick={() => void window.vt.torrents.recheck([t.id])}>
          Check files
        </Button>
        <Button size="sm" icon={<Copy className="size-3.5" />} onClick={() => {
          window.vt.shell.copy(`magnet:?xt=urn:btih:${t.id}&dn=${encodeURIComponent(t.name)}`);
          actions.toast({ title: "Magnet link copied", tone: "good" });
        }}>
          Copy magnet link
        </Button>
      </div>
    </div>
  );
}

function Item({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-bold tracking-wide text-ink-3 uppercase">{label}</dt>
      <dd className="mt-0.5 truncate text-ink-2 tabular-nums">{children}</dd>
    </div>
  );
}

/** polls something while the tab is open */
function usePoll<T>(fn: () => Promise<T>, ms: number, deps: unknown[]): T | null {
  const [v, setV] = useState<T | null>(null);
  useEffect(() => {
    let alive = true;
    const run = () => void fn().then((x) => alive && setV(x));
    run();
    const timer = setInterval(run, ms);
    return () => {
      alive = false;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return v;
}

const PRIO_OPTIONS = [
  { value: 0, label: "Skip" },
  { value: 4, label: "Normal" },
  { value: 7, label: "First" },
];

function Files({ t }: { t: Torrent }) {
  const res = usePoll(() => window.vt.torrents.files(t.id), 1500, [t.id]);
  const [local, setLocal] = useState<Record<number, number>>({});
  const files: TorrentFile[] | null = res?.files ?? null;
  const prioOf = (f: TorrentFile) => local[f.i] ?? f.prio ?? 4;
  const sorted = useMemo(() => (files ? [...files].sort((a, b) => a.path.localeCompare(b.path)) : null), [files]);
  if (!res) return <Spinner />;
  if (!sorted) return <div className="text-[13px] text-ink-3">The file list arrives once a peer sends it.</div>;
  const set = async (f: TorrentFile, prio: number) => {
    const all = new Map(files!.map((x) => [x.i, prioOf(x)]));
    all.set(f.i, prio);
    setLocal((l) => ({ ...l, [f.i]: prio }));
    const n = Math.max(...files!.map((x) => x.i)) + 1;
    const list = Array.from({ length: n }, (_, i) => all.get(i) ?? 0);
    const r = await window.vt.torrents.setFiles(t.id, list);
    if (!r.ok) actions.toast({ title: "Couldn't change that", body: r.error, tone: "bad" });
  };
  return (
    <ul className="flex flex-col gap-1" aria-label="Files">
      {sorted.map((f) => {
        const prio = prioOf(f);
        const frac = f.size > 0 ? (f.done ?? 0) / f.size : 1;
        return (
          <li key={f.i} className="rounded-xl px-2 py-2 hover:bg-panel">
            <div className="flex items-center gap-2.5">
              <Check checked={prio > 0} onChange={(on) => void set(f, on ? 4 : 0)} label={`Download ${f.path}`} />
              <div className="min-w-0 flex-1">
                <div className={cx("truncate text-[13px]", prio === 0 && "text-ink-3 line-through decoration-ink-3/40")} title={f.path}>
                  {f.path.split(/[\\/]/).pop()}
                </div>
                <div className="truncate text-[11.5px] text-ink-3">
                  {bytes(f.size)} · {percent(frac)}
                  {f.path.includes("/") || f.path.includes("\\") ? ` · ${f.path.split(/[\\/]/).slice(0, -1).join("/")}` : ""}
                </div>
              </div>
              <select
                aria-label={`Priority of ${f.path}`}
                className="field h-7 rounded-lg px-2 py-0 text-xs"
                value={prio === 1 ? 4 : prio}
                onChange={(e) => void set(f, Number(e.target.value))}
              >
                {PRIO_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
            {prio > 0 && <Bar value={frac} tone={frac >= 1 ? "good" : "holo"} className="mt-2 ml-7 h-1" />}
          </li>
        );
      })}
    </ul>
  );
}

function Peers({ t }: { t: Torrent }) {
  const res = usePoll(() => window.vt.torrents.peers(t.id), 2000, [t.id]);
  if (!res) return <Spinner />;
  const peers: Peer[] = res.peers ?? [];
  if (!peers.length) return <div className="text-[13px] text-ink-3">No peers connected right now.</div>;
  return (
    <div className="flex flex-col gap-1">
      <div className="mb-1 text-[12px] text-ink-3">
        {peers.length} connected · {peers.filter((p) => p.incoming).length} came to you · {peers.filter((p) => p.utp).length} on uTP
      </div>
      {peers.slice(0, 200).map((p) => (
        <div key={`${p.ip}:${p.port}`} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-[12.5px] hover:bg-panel">
          <div className="min-w-0 flex-1">
            <div className="truncate font-semibold text-ink-2">{p.client || "Unknown app"}</div>
            <div className="truncate text-[11.5px] text-ink-3">
              {p.ip} · {percent(p.progress)}
              {p.seed ? " · seed" : ""}
            </div>
          </div>
          <div className="flex gap-1">
            {p.utp && <Badge>uTP</Badge>}
            {p.encrypted && <Badge>enc</Badge>}
            {p.incoming && <Badge>in</Badge>}
          </div>
          <div className="w-[76px] text-right tabular-nums">
            <div className="text-ink-2">{p.down > 0 ? speed(p.down) : "—"}</div>
            <div className="text-[11px] text-ink-3">{p.up > 0 ? `↑ ${speed(p.up)}` : ""}</div>
          </div>
        </div>
      ))}
    </div>
  );
}

function Badge({ children }: { children: ReactNode }) {
  return <span className="rounded-md border border-line px-1.5 py-px text-[10px] font-bold text-ink-3 uppercase">{children}</span>;
}

function Trackers({ t }: { t: Torrent }) {
  const res = usePoll(() => window.vt.torrents.trackers(t.id), 3000, [t.id]);
  if (!res) return <Spinner />;
  const list: Tracker[] = res.trackers ?? [];
  if (!list.length) return <div className="text-[13px] text-ink-3">No trackers: peers come from the DHT and other peers.</div>;
  return (
    <div className="flex flex-col gap-1">
      {t.private && <div className="mb-2 rounded-xl border border-line px-3 py-2 text-[12.5px] text-ink-3">A private torrent: it talks only to its own tracker, so no extra trackers were added.</div>}
      {list.map((tr) => (
        <div key={tr.url} className="rounded-lg px-2 py-1.5 hover:bg-panel">
          <div className="flex items-center gap-2">
            <span className={cx("size-2 shrink-0 rounded-full", tr.working ? "bg-good" : tr.fails > 0 ? "bg-bad" : "bg-ink-3")} />
            <div className="min-w-0 flex-1 truncate text-[12.5px] text-ink-2" title={tr.url}>
              {tr.url}
            </div>
            {tr.boost && <Badge>boost</Badge>}
          </div>
          {(tr.message || tr.seeds >= 0) && (
            <div className="mt-0.5 ml-4 truncate text-[11.5px] text-ink-3">
              {tr.seeds >= 0 ? `${tr.seeds} seeds · ${tr.peers} peers` : ""}
              {tr.message ? `${tr.seeds >= 0 ? " · " : ""}${tr.message}` : ""}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
