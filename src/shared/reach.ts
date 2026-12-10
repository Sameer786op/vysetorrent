// Can other peers reach this PC? Reachable roughly doubles the peers a torrent can use, so the
// app says plainly whether it is, and what to do if not.
import type { RouterKind, SessionInfo } from "./types";

export type Reach =
  | { state: "yes"; why: string }
  | { state: "checking"; why: string }
  | { state: "no"; why: string; fix: string };

/** how long to wait for proof before saying "no" */
export const REACH_GRACE_MS = 3 * 60_000;

/** what kind of address the router's internet side has */
export function wanKind(ip: string | null | undefined): RouterKind {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec((ip ?? "").trim());
  if (!m) return "unknown";
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 0 || a === 127 || (a === 169 && b === 254) || a > 223) return "unknown";
  if (a === 10 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168)) return "private";
  if (a === 100 && b >= 64 && b < 128) return "cgnat";
  return "public";
}

export function reachability(s: SessionInfo | null, sinceStart: number, active: boolean): Reach {
  if (!s) return { state: "checking", why: "Starting the engine…" };
  if (s.incoming) return { state: "yes", why: "Other peers are connecting to you." };
  // a router behind another one (or behind the provider's shared address) can open the port on
  // itself and still not be reachable from the internet
  const behind = s.router === "private" || s.router === "cgnat";
  const mapped = s.portmaps.find((p) => p.ok);
  if (mapped && !behind) {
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
      why: !active
        ? "You'll know once something is downloading or seeding."
        : behind
          ? "Your router sits behind another one. Waiting to see whether peers still get through."
          : "Waiting for a peer to connect to you, or for your router to open the port. This takes a minute or two.",
    };
  }
  if (s.router === "cgnat") {
    return {
      state: "no",
      why: "Your internet provider shares one internet address between many customers (carrier-grade NAT), so peers can't reach you.",
      fix: "Downloads still work, but with fewer peers. Ask your provider for a public IP address (some charge a little for it).",
    };
  }
  if (s.router === "private") {
    const port = mapped?.port ?? s.port;
    return {
      state: "no",
      why: `${mapped ? `Your router opened port ${port}, but it` : "Your router"} sits behind another router (double NAT), so peers on the internet can't reach you.`,
      fix: `Downloads still work, but with fewer peers. Put the box from your internet provider in bridge mode, or forward port ${port} (TCP and UDP) on it to your own router. If it's already in bridge mode, ask your provider for a public IP address.`,
    };
  }
  const failed = s.portmaps.some((p) => !p.ok);
  return {
    state: "no",
    why: failed ? "Your router refused to open the port." : "No other peer has reached you yet.",
    fix: `Downloads still work, but with fewer peers. Turn on UPnP in your router, or forward port ${s.port} (TCP and UDP) to this PC. If Windows asked about the firewall, choose Allow.`,
  };
}
