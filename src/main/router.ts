// Asks the router, over UPnP on the local network, what internet address it has. A router whose
// own internet side has a private address sits behind another router (double NAT), or behind
// the provider's shared address: opening a port on it then isn't enough for peers to reach you,
// and the app says what to change instead. Nothing leaves the local network.
import { createSocket } from "node:dgram";
import { wanKind } from "@shared/reach";
import type { RouterKind } from "@shared/types";

const GATEWAYS = ["urn:schemas-upnp-org:device:InternetGatewayDevice:1", "urn:schemas-upnp-org:device:InternetGatewayDevice:2"];

/** a description address on this network (never one somewhere else, whatever a device says) */
function local(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "http:" && wanKind(u.hostname) === "private";
  } catch {
    return false;
  }
}

/** the routers that answer an SSDP search, as their description addresses */
function discover(waitMs: number): Promise<string[]> {
  return new Promise((resolve) => {
    const found = new Set<string>();
    const sock = createSocket({ type: "udp4", reuseAddr: true });
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      try {
        sock.close();
      } catch {
        /* already closed */
      }
      resolve([...found]);
    };
    sock.on("error", end);
    sock.on("message", (msg) => {
      const m = /^location:\s*(\S+)/im.exec(msg.toString("latin1"));
      if (m && local(m[1])) found.add(m[1]);
    });
    sock.bind(0, () => {
      for (const st of GATEWAYS) {
        const q = `M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`;
        sock.send(q, 1900, "239.255.255.250", () => undefined);
      }
      setTimeout(end, waitMs);
    });
  });
}

/** the WAN connection services a router describes: [service type, control address] */
export function wanServices(description: string, base: string): [string, string][] {
  const out: [string, string][] = [];
  for (const m of description.matchAll(/<service>([\s\S]*?)<\/service>/g)) {
    const type = /<serviceType>\s*(urn:schemas-upnp-org:service:WAN(?:IP|PPP)Connection:\d)\s*<\/serviceType>/.exec(m[1])?.[1];
    const ctl = /<controlURL>\s*([^<\s]+)\s*<\/controlURL>/.exec(m[1])?.[1];
    if (type && ctl) {
      try {
        out.push([type, new URL(ctl, base).toString()]);
      } catch {
        /* a broken address */
      }
    }
  }
  return out;
}

async function externalAddress(service: string, control: string): Promise<string | null> {
  if (!local(control)) return null;
  const body =
    '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    `<s:Body><u:GetExternalIPAddress xmlns:u="${service}"></u:GetExternalIPAddress></s:Body></s:Envelope>`;
  const r = await fetch(control, {
    method: "POST",
    headers: { "Content-Type": 'text/xml; charset="utf-8"', SOAPAction: `"${service}#GetExternalIPAddress"` },
    body,
    signal: AbortSignal.timeout(4000),
  });
  if (!r.ok) return null;
  return /<NewExternalIPAddress>\s*([^<\s]*)\s*</.exec(await r.text())?.[1] ?? null;
}

/** what kind of internet address the router has; "unknown" when no router answers */
export async function routerKind(): Promise<RouterKind> {
  for (const loc of await discover(3000)) {
    try {
      const desc = await (await fetch(loc, { signal: AbortSignal.timeout(4000) })).text();
      for (const [service, control] of wanServices(desc, loc)) {
        const kind = wanKind(await externalAddress(service, control).catch(() => null));
        if (kind !== "unknown") return kind;
      }
    } catch {
      /* this one didn't answer: the next */
    }
  }
  return "unknown";
}
