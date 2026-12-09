// Can other peers reach this PC? Reachable roughly doubles the peers a torrent can use, so the
// app says plainly whether it is, and what to do if not.
import type { SessionInfo } from "./types";

export type Reach =
  | { state: "yes"; why: string }
  | { state: "checking"; why: string }
  | { state: "no"; why: string; fix: string };

/** how long to wait for proof before saying "no" */
export const REACH_GRACE_MS = 3 * 60_000;

export function reachability(s: SessionInfo | null, sinceStart: number, active: boolean): Reach {
  if (!s) return { state: "checking", why: "Starting the engine…" };
  if (s.incoming) return { state: "yes", why: "Other peers are connecting to you." };
  const mapped = s.portmaps.find((p) => p.ok);
  if (mapped) {
    const via = mapped.via === "upnp" ? "UPnP" : "NAT-PMP";
    return { state: "yes", why: `Your router opened port ${mapped.port ?? s.port} (${via}).` };
  }
  if (s.listen.ok === false || !s.listening) {
    return {
      state: "no",
      why: `Port ${s.port || s.listen.port || "?"} couldn't be opened on this PC.`,
      fix: "Another app may be using it. Pick a different port in Settings › Network.",
    };
  }
  if (sinceStart < REACH_GRACE_MS || !active) {
    return {
      state: "checking",
      why: active
        ? "Waiting for a peer to connect to you, or for your router to open the port. This takes a minute or two."
        : "You'll know once something is downloading or seeding.",
    };
  }
  const failed = s.portmaps.some((p) => !p.ok);
  return {
    state: "no",
    why: failed ? "Your router refused to open the port." : "No other peer has reached you yet.",
    fix: `Downloads still work, but with fewer peers. Turn on UPnP in your router, or forward port ${s.port} (TCP and UDP) to this PC. If Windows asked about the firewall, choose Allow.`,
  };
}
