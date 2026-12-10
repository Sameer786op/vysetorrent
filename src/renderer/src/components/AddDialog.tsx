import { AnimatePresence, motion } from "motion/react";
import { AlertTriangle, File as FileIcon, FileUp, Folder, FolderOpen, HardDrive, Link2, RefreshCw, Users } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { findArchiveSets } from "@shared/archives";
import { bytes, percent } from "@shared/format";
import { SPACE_MARGIN } from "@shared/space";
import { findMagnet, isTorrentPath, magnetName } from "@shared/magnet";
import type { TorrentFile } from "@shared/types";
import { actions, useApp } from "@/store";
import { Button, Check, Modal, Skeleton, cx } from "./ui";

type Stage = "ask" | "loading" | "files" | "error" | "refresh";

/** one Add window: asks for a source if it has none, then shows the files and the folder */
export function AddDialog({ entry }: { entry: { key: number; source: string | null } }) {
  const settings = useApp((s) => s.settings);
  const [source, setSource] = useState<string | null>(entry.source);
  const [stage, setStage] = useState<Stage>(entry.source ? "loading" : "ask");
  const [error, setError] = useState("");
  const [name, setName] = useState("");
  const [files, setFiles] = useState<TorrentFile[] | null>(null);
  const [checked, setChecked] = useState<Record<number, boolean>>({});
  const [folder, setFolder] = useState(settings?.downloadDir ?? "");
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(true);
  // a magnet added (paused on its file list) by this window: removed again if the window is cancelled
  const addedId = useRef<string | null>(null);
  const existingId = useRef<string | null>(null);
  const finished = useRef(false);
  // the same download is already in the list and this file has new links for it
  const [fresh, setFresh] = useState<{ id: string; links: number; private: boolean } | null>(null);
  const peers = useApp((s) => {
    const id = addedId.current ?? existingId.current;
    const t = id ? s.torrents.find((x) => x.id === id) : null;
    return t ? t.seeds + t.peers : 0;
  });

  useEffect(() => {
    if (settings && !folder) setFolder(settings.downloadDir);
  }, [settings, folder]);

  const close = useCallback(
    (confirmed: boolean) => {
      if (!confirmed && addedId.current && !finished.current) void window.vt.torrents.remove([addedId.current], false);
      finished.current = true;
      setOpen(false);
      setTimeout(() => actions.doneAdding(entry.key), 220);
    },
    [entry.key],
  );

  const takeFiles = useCallback((list: TorrentFile[]) => {
    setFiles(list);
    // a new choice starts with everything ticked (a waiting magnet's files all sit at "skip")
    setChecked(Object.fromEntries(list.map((f) => [f.i, true])));
    setStage("files");
  }, []);

  // the source decides what comes next
  useEffect(() => {
    if (!source) return;
    let alive = true;
    let poll: ReturnType<typeof setInterval> | null = null;
    const fail = (msg: string) => {
      if (!alive) return;
      setError(msg);
      setStage("error");
    };
    const waitForFiles = (id: string) => {
      const check = async () => {
        const r = await window.vt.torrents.files(id);
        if (!alive) return;
        if (r.ok && r.files) {
          if (poll) clearInterval(poll);
          takeFiles(r.files);
        }
      };
      void check();
      poll = setInterval(() => void check(), 1000);
    };
    (async () => {
      setStage("loading");
      if (source.startsWith("pending:")) {
        // a magnet added earlier whose files were never chosen
        const id = source.slice(8);
        existingId.current = id;
        const t = useApp.getState().torrents.find((x) => x.id === id);
        setName(t?.name ?? "");
        if (t) setFolder(t.path);
        waitForFiles(id);
        return;
      }
      const pv = await window.vt.torrents.preview(source);
      if (!alive) return;
      if (!pv.ok) return fail(pv.error || "That doesn't look like a torrent.");
      setName(pv.name || magnetName(source));
      if (pv.duplicate && (pv.newLinks ?? 0) > 0) {
        const t = useApp.getState().torrents.find((x) => x.id === pv.id);
        setFresh({ id: pv.id, links: pv.newLinks ?? 0, private: !!(pv.private ?? t?.private) });
        setStage("refresh");
        return;
      }
      if (pv.duplicate) {
        actions.toast({ title: "Already in your list", body: pv.name || undefined, tone: "info" });
        useApp.setState({ selected: pv.id, page: "downloads", filter: "all" });
        close(true);
        return;
      }
      if (pv.files) {
        takeFiles(pv.files);
        return;
      }
      // a magnet: start fetching the file list right away, nothing downloads until it's confirmed
      const r = await window.vt.torrents.add({ source, path: settings?.downloadDir ?? folder, pending: true });
      if (!alive) {
        if (r.ok && r.id) void window.vt.torrents.remove([r.id as string], false);
        return;
      }
      if (!r.ok) {
        if (r.duplicate && r.id) {
          actions.toast({ title: "Already in your list", tone: "info" });
          useApp.setState({ selected: r.id as string });
          close(true);
          return;
        }
        return fail(r.error || "Couldn't add the magnet link.");
      }
      addedId.current = r.id as string;
      waitForFiles(r.id as string);
    })();
    return () => {
      alive = false;
      if (poll) clearInterval(poll);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source]);

  const chosen = useMemo(() => (files ?? []).filter((f) => checked[f.i]), [files, checked]);
  const chosenSize = chosen.reduce((n, f) => n + f.size, 0);
  const total = (files ?? []).reduce((n, f) => n + f.size, 0);
  const allOn = files ? chosen.length === files.length : false;

  const priorities = (): number[] | null => {
    if (!files) return null;
    const n = Math.max(...files.map((f) => f.i)) + 1;
    const list = new Array(n).fill(0);
    for (const f of files) list[f.i] = checked[f.i] ? 4 : 0;
    return list;
  };

  const start = async (everything = false) => {
    if (!source) return;
    setBusy(true);
    const prios = everything ? null : priorities();
    let r;
    const id = addedId.current ?? existingId.current;
    if (id) r = await window.vt.torrents.confirm(id, folder, prios);
    else r = await window.vt.torrents.add({ source, path: folder, priorities: prios ?? undefined });
    setBusy(false);
    if (!r.ok) {
      actions.toast({ title: "Couldn't start it", body: r.error, tone: "bad" });
      return;
    }
    actions.toast({ title: "Downloading", body: name || undefined, tone: "good" });
    close(true);
  };

  const useLinks = async () => {
    if (!source || !fresh) return;
    setBusy(true);
    const r = await window.vt.torrents.refresh(source);
    setBusy(false);
    if (!r.ok) {
      actions.toast({ title: "Couldn't use them", body: r.error, tone: "bad" });
      return;
    }
    actions.toast({ title: "Updated with the new links", body: name || undefined, tone: "good" });
    useApp.setState({ selected: fresh.id, page: "downloads" });
    close(true);
  };

  const pickFolder = async () => {
    const f = await window.vt.dialog.pickFolder(folder);
    if (f) setFolder(f);
  };

  const footer =
    stage === "ask" ? null : (
      <>
        <div className="mr-auto min-w-0 text-[12.5px] text-ink-3 tabular-nums">
          {files ? `${chosen.length} of ${files.length} files · ${bytes(chosenSize)}${chosenSize !== total ? ` of ${bytes(total)}` : ""}` : ""}
        </div>
        <Button variant="ghost" onClick={() => close(false)}>
          Cancel
        </Button>
        {stage === "refresh" ? (
          <Button variant="primary" icon={<RefreshCw className="size-3.5" />} onClick={() => void useLinks()} busy={busy}>
            Use the new links
          </Button>
        ) : stage === "loading" && (addedId.current || existingId.current) ? (
          <Button variant="primary" onClick={() => void start(true)} busy={busy}>
            Download everything
          </Button>
        ) : (
          <Button variant="primary" onClick={() => void start()} disabled={stage !== "files" || chosen.length === 0} busy={busy}>
            Start download
          </Button>
        )}
      </>
    );

  return (
    <Modal open={open} onClose={() => close(false)} title={name || "Add a torrent"} width={640} footer={footer} label="Add a torrent">
      {stage === "ask" && <AskSource onSource={setSource} />}
      {stage === "refresh" && fresh && <FreshLinks id={fresh.id} links={fresh.links} isPrivate={fresh.private} />}
      {stage !== "ask" && stage !== "refresh" && (
        <div className="flex flex-col gap-4">
          <FolderRow folder={folder} onPick={() => void pickFolder()} need={files ? chosenSize : null} chosen={chosen} />
          {stage === "loading" && (
            <div>
              <div className="mb-3 flex items-center gap-2 text-[13px] text-ink-2">
                <Users className="size-4 text-holo-1" />
                {peers > 0 ? `Getting the file list from ${peers} ${peers === 1 ? "peer" : "peers"}…` : "Getting file list… looking for peers"}
              </div>
              <div className="flex flex-col gap-2">
                {[0, 1, 2, 3].map((i) => (
                  <Skeleton key={i} className="h-9" />
                ))}
              </div>
            </div>
          )}
          {stage === "error" && <div className="rounded-xl border border-bad/30 bg-bad/10 px-4 py-3 text-[13px] text-bad">{error}</div>}
          {stage === "files" && files && (
            <div className="rounded-2xl border border-line">
              <div className="flex items-center gap-3 border-b border-line px-3 py-2">
                <Check
                  checked={allOn}
                  indeterminate={!allOn && chosen.length > 0}
                  onChange={(on) => setChecked(Object.fromEntries(files.map((f) => [f.i, on])))}
                  label="All files"
                />
                <span className="text-[12.5px] font-semibold text-ink-2">All files</span>
              </div>
              <ul className="max-h-[42vh] overflow-y-auto py-1" aria-label="Files in this torrent">
                {[...files]
                  .sort((a, b) => a.path.localeCompare(b.path))
                  .map((f) => (
                    <li key={f.i} className="flex items-center gap-3 px-3 py-1.5 hover:bg-panel">
                      <Check checked={!!checked[f.i]} onChange={(on) => setChecked((c) => ({ ...c, [f.i]: on }))} label={f.path} />
                      <FileIcon className="size-3.5 shrink-0 text-ink-3" />
                      <FileName path={f.path} off={!checked[f.i]} />
                      <span className="shrink-0 text-[12px] text-ink-3 tabular-nums">{bytes(f.size)}</span>
                    </li>
                  ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

/** this download is already in the list; the file brings new trackers or web links for it */
function FreshLinks({ id, links, isPrivate }: { id: string; links: number; isPrivate: boolean }) {
  const t = useApp((s) => s.torrents.find((x) => x.id === id));
  const have = t ? (t.size > 0 ? t.done / t.size : t.progress) : 0;
  return (
    <div className="flex gap-3 rounded-2xl border border-holo-1/30 bg-holo-1/5 p-4" aria-label="Already in your list">
      <RefreshCw className="mt-0.5 size-4 shrink-0 text-holo-1" />
      <div className="min-w-0 text-[13px] leading-snug text-ink-2">
        <div className="text-[14px] font-semibold text-ink">It's already in your list</div>
        <p className="mt-1.5">
          This file has {links === 1 ? "a new link" : `${links} new links`} for it (trackers or web links it hasn't got). With them it carries on from{" "}
          {percent(have)}: nothing it has downloaded is lost.
        </p>
        {isPrivate && <p className="mt-1.5 text-ink-3">Its old links are dropped: a site turns an old passkey or an expired link away anyway.</p>}
      </div>
    </div>
  );
}

/** "Show\Extras\readme.txt" → readme.txt, then its folder dimmed (the torrent's own top folder left out). */
function FileName({ path, off }: { path: string; off: boolean }) {
  const parts = path.split(/[\\/]/);
  const base = parts.pop() ?? path;
  if (parts.length) parts.shift();
  const dir = parts.join("\\");
  return (
    <span className="flex min-w-0 flex-1 items-baseline gap-2 text-[13px]" title={path}>
      <span className={cx("truncate", off && "text-ink-3")}>{base}</span>
      {dir && <span className="truncate text-[11.5px] text-ink-3">{dir}</span>}
    </span>
  );
}

/** how much room the folder's drive has, and whether the chosen files (and unpacking them) fit */
function Room({ folder, need, chosen }: { folder: string; need: number | null; chosen: TorrentFile[] }) {
  const autoUnpack = useApp((s) => s.settings?.autoUnpack ?? false);
  const [room, setRoom] = useState<{ free: number | null; drive: string } | null>(null);
  useEffect(() => {
    if (!folder) return;
    let alive = true;
    const ask = () => void window.vt.space.free(folder).then((r) => alive && setRoom(r));
    ask();
    const every = setInterval(ask, 15_000);
    return () => {
      alive = false;
      clearInterval(every);
    };
  }, [folder]);
  const archives = useMemo(() => (autoUnpack ? findArchiveSets(chosen).reduce((n, s) => n + s.size, 0) : 0), [autoUnpack, chosen]);
  if (!room || room.free === null) return null;
  const { free, drive } = room;
  let tone = "text-ink-3";
  let text = `${drive} has ${bytes(free)} free`;
  if (need !== null && need + SPACE_MARGIN > free) {
    tone = "text-bad";
    text = `Not enough room: this needs ${bytes(need)} and ${drive} has ${bytes(free)} free.`;
  } else if (need !== null && archives > 0 && need + archives + SPACE_MARGIN > free) {
    tone = "text-warn";
    text = `Room to download it, but not to unpack it afterwards: that needs about ${bytes(archives)} more. ${drive} has ${bytes(free)} free.`;
  }
  const alarm = tone !== "text-ink-3";
  return (
    <div className={cx("mt-1 flex items-start gap-1.5 text-[12px] leading-snug", tone)} aria-live="polite" aria-label="Room on the drive">
      {alarm ? <AlertTriangle className="mt-px size-3.5 shrink-0" /> : <HardDrive className="mt-px size-3.5 shrink-0" />}
      <span>{text}</span>
    </div>
  );
}

function FolderRow({ folder, onPick, need, chosen }: { folder: string; onPick(): void; need: number | null; chosen: TorrentFile[] }) {
  return (
    <div className="flex items-center gap-3 rounded-2xl border border-line bg-black/20 px-3.5 py-2.5">
      <Folder className="size-4 shrink-0 text-ink-3" />
      <div className="min-w-0 flex-1">
        <div className="text-[11px] font-bold tracking-wide text-ink-3 uppercase">Save to</div>
        <div className="truncate text-[13px] text-ink-2" title={folder}>
          {folder}
        </div>
        <Room folder={folder} need={need} chosen={chosen} />
      </div>
      <Button size="sm" variant="line" icon={<FolderOpen className="size-3.5" />} onClick={onPick}>
        Change
      </Button>
    </div>
  );
}

function AskSource({ onSource }: { onSource(s: string): void }) {
  const [text, setText] = useState("");
  const [hover, setHover] = useState(false);
  const magnet = findMagnet(text);
  const pick = async () => {
    const paths = await window.vt.dialog.pickTorrent();
    if (paths[0]) onSource(paths[0]);
    for (const p of paths.slice(1)) actions.add(p);
  };
  return (
    <div className="flex flex-col gap-4 pb-1">
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (magnet) onSource(magnet);
        }}
      >
        <label className="relative flex flex-1 items-center">
          <Link2 className="pointer-events-none absolute left-3.5 size-4 text-ink-3" />
          <input
            autoFocus
            className="field h-11 w-full pl-10 text-[14px]"
            placeholder="Paste a magnet link"
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-label="Magnet link"
          />
        </label>
        <Button type="submit" variant="primary" size="md" className="h-11" disabled={!magnet}>
          Next
        </Button>
      </form>
      <AnimatePresence>
        {text && !magnet && (
          <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} className="-mt-2 text-[12.5px] text-warn">
            That isn't a magnet link. It starts with magnet:?xt=…
          </motion.div>
        )}
      </AnimatePresence>
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setHover(true);
        }}
        onDragLeave={() => setHover(false)}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setHover(false);
          const paths = [...e.dataTransfer.files].map((f) => window.vt.pathForFile(f)).filter(isTorrentPath);
          if (paths[0]) onSource(paths[0]);
          for (const p of paths.slice(1)) actions.add(p);
        }}
        className={cx(
          "flex flex-col items-center justify-center rounded-2xl border border-dashed px-6 py-9 text-center transition-colors duration-150",
          hover ? "border-holo-1 bg-holo-1/5" : "border-line-2",
        )}
      >
        <FileUp className={cx("mb-3 size-7 transition-colors", hover ? "text-holo-1" : "text-ink-3")} />
        <div className="text-[14px] font-semibold">Drop a .torrent file here</div>
        <div className="mt-1 text-[12.5px] text-ink-3">or</div>
        <Button className="mt-3" size="sm" variant="line" onClick={() => void pick()}>
          Choose a file
        </Button>
      </div>
    </div>
  );
}
