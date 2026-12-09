// Measures this PC's internet line (Cloudflare's speed test endpoints), so upload can be capped
// just under the line: a full upload delays the small replies every download depends on.
import { net } from "electron";
import type { LineProgress } from "@shared/api";
import type { LineSpeed } from "@shared/types";

const BASE = "https://speed.cloudflare.com";
const STREAMS = 4;

/** bytes/s from samples: the best 2-second stretch after a 1-second warm-up (TCP ramp) */
export function steadyRate(samples: Array<{ t: number; bytes: number }>, warmMs = 1000, windowMs = 2000): number {
  if (samples.length < 2) return 0;
  const t0 = samples[0].t;
  let best = 0;
  let j = 0;
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].t - t0 < warmMs) continue;
    while (j < i && samples[i].t - samples[j].t > windowMs) j++;
    const dt = (samples[i].t - samples[j].t) / 1000;
    if (dt >= windowMs / 2000) best = Math.max(best, (samples[i].bytes - samples[j].bytes) / dt);
  }
  if (best > 0) return best;
  const last = samples[samples.length - 1];
  return last.bytes / Math.max(0.001, (last.t - t0) / 1000);
}

async function download(seconds: number, onRate: (r: number, pct: number) => void): Promise<number> {
  const ctl = new AbortController();
  const start = Date.now();
  let total = 0;
  const samples = [{ t: start, bytes: 0 }];
  const stop = setTimeout(() => ctl.abort(), seconds * 1000);
  const one = async () => {
    // 100 MB per request is more than any stream needs in the time given: the timer ends it
    const res = await net.fetch(`${BASE}/__down?bytes=100000000`, { signal: ctl.signal });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      const t = Date.now();
      if (t - samples[samples.length - 1].t >= 100) {
        samples.push({ t, bytes: total });
        onRate(steadyRate(samples), Math.min(100, ((t - start) / (seconds * 1000)) * 100));
      }
    }
  };
  await Promise.allSettled(Array.from({ length: STREAMS }, one));
  clearTimeout(stop);
  samples.push({ t: Date.now(), bytes: total });
  if (total === 0) throw new Error("No answer from the speed test server.");
  return steadyRate(samples);
}

async function upload(seconds: number, estimate: number, onRate: (r: number, pct: number) => void): Promise<number> {
  // each request sized so all of them together take about `seconds` at the first estimate
  const start = Date.now();
  let sent = 0;
  const samples = [{ t: start, bytes: 0 }];
  const deadline = start + seconds * 1000;
  const chunk = Math.max(256 * 1024, Math.min(16 * 1024 * 1024, Math.round((estimate * 0.5) / STREAMS)));
  const body = new Uint8Array(chunk);
  for (let i = 0; i < body.length; i += 4096) body[i] = (i * 2654435761) & 255;
  const one = async () => {
    while (Date.now() < deadline) {
      const res = await net.fetch(`${BASE}/__up`, { method: "POST", body, signal: AbortSignal.timeout(seconds * 2000) });
      await res.arrayBuffer().catch(() => undefined);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      sent += chunk;
      const t = Date.now();
      samples.push({ t, bytes: sent });
      onRate(steadyRate(samples, 0, 3000), Math.min(100, ((t - start) / (seconds * 1000)) * 100));
    }
  };
  await Promise.allSettled(Array.from({ length: STREAMS }, one));
  if (sent === 0) throw new Error("The upload test didn't get through.");
  return steadyRate(samples, 0, 3000);
}

/** about 15 seconds: download for 7, upload for 7 */
export async function measureLine(onProgress: (p: LineProgress) => void): Promise<LineSpeed> {
  const down = await download(7, (rate, pct) => onProgress({ phase: "down", rate, pct }));
  // a first small upload tells how big the real ones should be
  const t0 = Date.now();
  const probe = new Uint8Array(512 * 1024);
  const r = await net.fetch(`${BASE}/__up`, { method: "POST", body: probe, signal: AbortSignal.timeout(20_000) });
  await r.arrayBuffer().catch(() => undefined);
  const estimate = probe.byteLength / Math.max(0.05, (Date.now() - t0) / 1000);
  const up = await upload(7, estimate, (rate, pct) => onProgress({ phase: "up", rate, pct }));
  onProgress({ phase: "done", rate: up, pct: 100 });
  return { down: Math.round(down), up: Math.round(up), at: Date.now() };
}

/** the upload cap auto-tune sets: 80% of the measured upload, never below 20 KB/s */
export { autoUploadCap } from "@shared/limits";
