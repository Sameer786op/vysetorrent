import { AnimatePresence, motion } from "motion/react";
import { FileDown, Gauge, Rocket, ShieldCheck, Wifi } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { findMagnet, isTorrentPath } from "@shared/magnet";
import { AddDialog } from "@/components/AddDialog";
import { PasswordDialog, RemoveDialog, Toasts } from "@/components/Dialogs";
import { Mark } from "@/components/Logo";
import { Sidebar } from "@/components/Sidebar";
import { Button, Modal } from "@/components/ui";
import { Downloads } from "@/pages/Downloads";
import { Settings } from "@/pages/Settings";
import { actions, connect, useApp } from "@/store";

export default function App() {
  const page = useApp((s) => s.page);
  const adding = useApp((s) => s.adding);
  const [dragging, setDragging] = useState(false);

  useEffect(() => connect(), []);

  // Ctrl+V anywhere outside a text field: a magnet link opens the Add window
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement;
      if (target.closest("input, textarea")) return;
      const text = e.clipboardData?.getData("text") ?? "";
      const m = findMagnet(text);
      if (m) {
        e.preventDefault();
        actions.add(m);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, []);

  // .torrent files dropped anywhere on the window
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes("Files");
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth++;
      setDragging(true);
    };
    const leave = () => {
      depth = Math.max(0, depth - 1);
      if (!depth) setDragging(false);
    };
    const over = (e: DragEvent) => hasFiles(e) && e.preventDefault();
    const drop = (e: DragEvent) => {
      depth = 0;
      setDragging(false);
      if (!e.dataTransfer || e.defaultPrevented) return;
      e.preventDefault();
      const paths = [...e.dataTransfer.files].map((f) => window.vt.pathForFile(f)).filter(isTorrentPath);
      if (!paths.length) {
        const text = e.dataTransfer.getData("text");
        const m = findMagnet(text);
        if (m) actions.add(m);
        else if (e.dataTransfer.files.length) actions.toast({ title: "Only .torrent files can go in here", tone: "info" });
        return;
      }
      for (const p of paths) actions.add(p);
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
    };
  }, []);

  return (
    <div className="flex h-full overflow-hidden">
      <Sidebar />
      <main className="flex min-w-0 flex-1">
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={page}
            className="flex min-w-0 flex-1"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
          >
            {page === "downloads" ? <Downloads /> : <Settings />}
          </motion.div>
        </AnimatePresence>
      </main>
      {adding[0] && <AddDialog key={adding[0].key} entry={adding[0]} />}
      <RemoveDialog />
      <PasswordDialog />
      <FirstRun />
      <Toasts />
      <AnimatePresence>
        {dragging && (
          <motion.div
            className="pointer-events-none fixed inset-3 z-[70] flex items-center justify-center rounded-[28px] border-2 border-dashed border-holo-1/70 bg-black/60"
            initial={{ opacity: 0, scale: 0.98 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
          >
            <div className="flex flex-col items-center gap-3">
              <FileDown className="size-10 text-holo-1" />
              <div className="font-display text-xl font-semibold">Drop to add</div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function FirstRun() {
  const s = useApp((x) => x.settings);
  const open = !!s && !s.welcomed;
  const done = () => void actions.setSettings({ welcomed: true });
  return (
    <Modal open={open} onClose={done} width={560} label="Welcome">
      <div className="flex flex-col items-center pt-7 text-center">
        <div className="relative mb-5">
          <div className="holo-bg absolute -inset-5 rounded-full opacity-25 blur-2xl" />
          <div className="relative">
            <Mark size={64} />
          </div>
        </div>
        <h2 className="font-display text-2xl font-semibold tracking-tight">
          Welcome to Vyse <span className="holo-text">Torrent</span>
        </h2>
        <p className="mt-2 max-w-md text-[13.5px] leading-relaxed text-ink-3">
          No torrent app can go faster than the people sharing a file, or your line. What makes a real difference is how many of them you reach. That's what this one is tuned for.
        </p>
      </div>
      <div className="mt-6 flex flex-col gap-3">
        <Point icon={<Rocket className="size-4 text-holo-1" />} title="More peers, sooner">
          More connections, a faster start, DHT and peer exchange, and a daily-checked list of working trackers on public torrents.
        </Point>
        <Point icon={<Gauge className="size-4 text-holo-3" />} title="Upload that doesn't slow you down">
          Measure your line once (Settings › Speed) and upload is held just under it, so downloads keep moving.
        </Point>
        <Point icon={<Wifi className="size-4 text-good" />} title="Reachable">
          Your router is asked to open a port for you. If Windows asks about the firewall, choose <b className="text-ink-2">Allow</b>: peers can then connect to you too.
        </Point>
        <Point icon={<ShieldCheck className="size-4 text-holo-4" />} title="Private torrents stay private">
          They only ever talk to their own tracker.
        </Point>
      </div>
      <div className="mt-6 flex justify-center pb-2">
        <Button variant="primary" size="lg" onClick={done}>
          Let's go
        </Button>
      </div>
    </Modal>
  );
}

function Point({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-3 rounded-2xl border border-line bg-black/20 px-4 py-3">
      <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl bg-panel-2">{icon}</div>
      <div>
        <div className="text-[14px] font-semibold">{title}</div>
        <div className="mt-0.5 text-[12.5px] leading-relaxed text-ink-3">{children}</div>
      </div>
    </div>
  );
}
