import { eta, percent, bytes } from "@shared/format";
import { cantStart } from "@shared/trouble";
import type { Torrent } from "@shared/types";

export type Tone = "holo" | "good" | "muted" | "bad" | "warn";

export const STATE_LABEL: Record<Torrent["state"], string> = {
  checking: "Checking files",
  metadata: "Getting file list",
  pending: "Choose files",
  downloading: "Downloading",
  queued: "In the queue",
  paused: "Paused",
  seeding: "Seeding",
  stopped: "Done",
  moving: "Moving files",
  error: "Problem",
};

export function tone(t: Torrent): Tone {
  if (t.state === "error") return "bad";
  if (t.state === "seeding" || t.state === "stopped") return "good";
  if (t.state === "paused" || t.state === "queued") return "muted";
  if (t.state === "pending") return "warn";
  return "holo";
}

/** "1.2 GB of 4.3 GB · 28% · 3m 10s left" */
export function progressLine(t: Torrent): string {
  if (t.state === "metadata") return t.peers + t.seeds > 0 ? `Asking ${t.peers + t.seeds} peers for the file list…` : "Looking for peers…";
  if (t.state === "pending") return "The file list is here: pick what to download";
  if (t.state === "error") return t.error || "Something went wrong";
  if (t.complete) {
    const ratio = t.downloaded > 0 ? (t.uploaded / Math.max(t.size, t.downloaded)).toFixed(2) : "0.00";
    return `${bytes(t.size)} · shared ${bytes(t.uploaded)} (ratio ${ratio})`;
  }
  const parts = [`${bytes(t.done)} of ${bytes(t.size)}`, percent(t.size > 0 ? t.done / t.size : t.progress)];
  if (t.state === "downloading") {
    const left = eta(t.size - t.done, t.down);
    if (left) parts.push(`${left} left`);
    else if (t.seeds + t.peers === 0 && !cantStart(t)) parts.push("looking for peers");
  }
  return parts.join(" · ");
}

export function fraction(t: Torrent): number {
  if (t.state === "pending" || t.state === "metadata") return 0; // nothing chosen yet
  if (t.size > 0) return t.done / t.size;
  return t.progress;
}
