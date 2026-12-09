import { AnimatePresence, motion } from "motion/react";
import { CheckCircle2, Eye, EyeOff, Info, KeyRound, Trash2, XCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { actions, useApp } from "@/store";
import { Button, Modal, cx } from "./ui";

export function RemoveDialog() {
  const ids = useApp((s) => s.removing);
  const torrents = useApp((s) => s.torrents);
  const [files, setFiles] = useState(false);
  const [busy, setBusy] = useState(false);
  const unpack = useApp((s) => s.unpack);
  const list = ids ? torrents.filter((t) => ids.includes(t.id)) : [];
  const unpacked = list.some((t) => unpack[t.id]?.some((s) => s.state === "done"));
  const title = list.length === 1 ? `Remove “${list[0].name}”?` : `Remove ${list.length} downloads?`;
  const close = () => {
    actions.askRemove(null);
    setFiles(false);
  };
  const go = async () => {
    if (!ids) return;
    setBusy(true);
    const r = await window.vt.torrents.remove(ids, files);
    setBusy(false);
    if (!r.ok) actions.toast({ title: "Couldn't remove it", body: r.error, tone: "bad" });
    else {
      if (r.warning) actions.toast({ title: "Removed", body: String(r.warning), tone: "info" });
      if (ids.includes(useApp.getState().selected ?? "")) actions.select(null);
    }
    close();
  };
  return (
    <Modal
      open={!!ids && list.length > 0}
      onClose={close}
      title={title}
      width={480}
      label="Remove"
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant={files ? "danger" : "primary"} icon={<Trash2 className="size-4" />} busy={busy} onClick={() => void go()}>
            Remove
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2" role="radiogroup" aria-label="What happens to the files">
        <Choice on={!files} onClick={() => setFiles(false)} title="Keep the files" text="Only take it off the list. Everything downloaded stays where it is." />
        <Choice
          on={files}
          onClick={() => setFiles(true)}
          title="Move the files to the Recycle Bin"
          text={unpacked ? "The folders unpacked from it go too. You can still get everything back from the Recycle Bin." : "You can still get them back from the Recycle Bin."}
        />
      </div>
    </Modal>
  );
}

/** asks for the password of a locked archive; it is used once and never saved */
export function PasswordDialog() {
  const asking = useApp((s) => s.asking);
  const set = useApp((s) => (s.asking ? s.unpack[s.asking.id]?.find((x) => x.key === s.asking!.key) : undefined));
  const torrent = useApp((s) => (s.asking ? s.torrents.find((t) => t.id === s.asking!.id) : undefined));
  const [pw, setPw] = useState("");
  const [show, setShow] = useState(false);
  // a password was sent: the window waits to hear whether it opened the archive
  const [trying, setTrying] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const state = set?.state;
  const open = !!asking && !!set && (state === "password" || (trying && (state === "waiting" || state === "unpacking")));
  const close = () => {
    setTrying(false);
    actions.closePassword();
  };
  const focus = () => setTimeout(() => input.current?.focus(), 60);
  useEffect(() => {
    setPw("");
    setTrying(false);
    if (asking) focus();
  }, [asking?.id, asking?.key]);
  useEffect(() => {
    if (!trying) return;
    if (state === "password") {
      // it didn't work: say so and let them try again
      setTrying(false);
      setPw("");
      focus();
    } else if ((state === "unpacking" && (set?.percent ?? 0) > 0) || (state && state !== "waiting" && state !== "unpacking")) {
      close();
    }
  }, [trying, state, set?.percent]);
  useEffect(() => {
    // a big archive can sit at 0% for a moment; the row shows how it goes from there
    if (!trying) return;
    const t = setTimeout(close, 6000);
    return () => clearTimeout(t);
  }, [trying]);
  const go = () => {
    if (!asking || !pw || trying) return;
    setTrying(true);
    void window.vt.unpack.password(asking.id, asking.key, pw);
  };
  const skip = () => {
    if (asking) void window.vt.unpack.skip(asking.id, asking.key);
    close();
  };
  return (
    <Modal
      open={open}
      onClose={close}
      width={460}
      label="Password"
      title={
        <span className="flex items-center gap-2">
          <KeyRound className="size-4 text-warn" /> This archive is locked
        </span>
      }
      footer={
        <>
          <Button variant="ghost" onClick={skip}>
            Leave it packed
          </Button>
          <Button variant="primary" disabled={!pw} busy={trying} onClick={go}>
            Unpack
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-[13.5px] leading-relaxed text-ink-2">
          <b>{set?.name}</b>
          {torrent ? <span className="text-ink-3"> in {torrent.name}</span> : null} needs a password. It's used for this archive only and isn't saved.
        </p>
        <div className="relative">
          <input
            ref={input}
            type={show ? "text" : "password"}
            aria-label="Archive password"
            className={cx("field h-11 w-full rounded-xl pr-11 pl-3.5 text-[14px]", set?.wrongPassword && "border-bad/50")}
            placeholder="Password"
            value={pw}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setPw(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && go()}
          />
          <button
            type="button"
            aria-label={show ? "Hide the password" : "Show the password"}
            className="absolute top-1/2 right-2 flex size-8 -translate-y-1/2 items-center justify-center rounded-lg text-ink-3 hover:bg-panel-2 hover:text-ink-2"
            onClick={() => setShow((v) => !v)}
          >
            {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
          </button>
        </div>
        <AnimatePresence>
          {set?.wrongPassword && !trying && (
            <motion.div initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="text-[12.5px] text-bad">
              That password didn't work. Try again?
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </Modal>
  );
}

function Choice({ on, onClick, title, text }: { on: boolean; onClick(): void; title: string; text: string }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={on}
      onClick={onClick}
      className={cx(
        "flex items-start gap-3 rounded-2xl border px-4 py-3 text-left transition-colors duration-150",
        on ? "border-line-2 bg-panel-2" : "border-line hover:bg-panel",
      )}
    >
      <span className={cx("mt-0.5 flex size-[18px] shrink-0 items-center justify-center rounded-full border", on ? "border-transparent holo-bg" : "border-line-2")}>
        {on && <span className="size-1.5 rounded-full bg-on-holo" />}
      </span>
      <span>
        <span className="block text-[14px] font-semibold">{title}</span>
        <span className="mt-0.5 block text-[12.5px] text-ink-3">{text}</span>
      </span>
    </button>
  );
}

export function Toasts() {
  const toasts = useApp((s) => s.toasts);
  return (
    <div className="pointer-events-none fixed right-5 bottom-5 z-[60] flex w-[340px] flex-col items-end gap-2" aria-live="polite">
      <AnimatePresence initial={false}>
        {toasts.map((t) => (
          <motion.div
            key={t.key}
            layout
            initial={{ opacity: 0, y: 16, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, x: 30, transition: { duration: 0.18 } }}
            transition={{ type: "spring", stiffness: 480, damping: 34 }}
            className="raised pointer-events-auto flex w-full items-start gap-3 rounded-2xl px-4 py-3"
            role="status"
            onClick={() => actions.dismiss(t.key)}
          >
            {t.tone === "good" ? (
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-good" />
            ) : t.tone === "bad" ? (
              <XCircle className="mt-0.5 size-4 shrink-0 text-bad" />
            ) : (
              <Info className="mt-0.5 size-4 shrink-0 text-holo-1" />
            )}
            <div className="min-w-0 flex-1">
              <div className="text-[13.5px] font-semibold">{t.title}</div>
              {t.body && <div className="mt-0.5 line-clamp-2 text-[12.5px] text-ink-3">{t.body}</div>}
              {t.action && (
                <Button
                  size="sm"
                  variant="holo"
                  className="mt-2.5"
                  onClick={(e) => {
                    e.stopPropagation();
                    actions.dismiss(t.key);
                    if (t.action?.run === "update") window.vt.update.install();
                  }}
                >
                  {t.action.label}
                </Button>
              )}
            </div>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}
