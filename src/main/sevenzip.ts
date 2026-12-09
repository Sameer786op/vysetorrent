// Talking to 7-Zip's command line (resources/7zip/7z.exe), and to Windows' own tar.exe when 7-Zip
// is missing. No Electron here, so the tests can drive the real 7z.exe.
import { spawn } from "node:child_process";

export interface Entry {
  path: string;
  size: number;
  folder: boolean;
  encrypted: boolean;
}

export type FailKind = "password" | "missing" | "notArchive" | "space" | "other";

export interface RunResult {
  code: number;
  out: string;
  err: string;
  aborted: boolean;
}

/** a password nobody uses: 7-Zip asks on the console when an archive needs one and none was given */
const NO_PASSWORD = "vt-no-password";

export function listArgs(file: string, password?: string): string[] {
  return ["l", "-slt", "-ba", "-sccUTF-8", `-p${password || NO_PASSWORD}`, "--", file];
}

export function extractArgs(file: string, outDir: string, password?: string): string[] {
  // -bsp1: progress on stdout, -bso0: no other chatter there, errors stay on stderr
  return ["x", "-y", "-bb0", "-bsp1", "-bso0", "-sccUTF-8", "-aou", `-p${password || NO_PASSWORD}`, `-o${outDir}`, "--", file];
}

/** `7z l -slt -ba` output: one block of "Key = value" lines per entry */
export function parseSlt(text: string): Entry[] {
  const out: Entry[] = [];
  let cur: Record<string, string> = {};
  const flush = () => {
    if (cur.Path !== undefined) {
      out.push({
        path: cur.Path,
        size: Number(cur.Size) || 0,
        folder: cur.Folder === "+" || (cur.Attributes ?? "").startsWith("D"),
        encrypted: cur.Encrypted === "+",
      });
    }
    cur = {};
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) {
      flush();
      continue;
    }
    const i = line.indexOf(" = ");
    if (i < 0) continue;
    const key = line.slice(0, i);
    // a new entry can start without a blank line in between
    if (key === "Path" && cur.Path !== undefined) flush();
    cur[key] = line.slice(i + 3);
  }
  flush();
  return out;
}

/** the last "NN%" in a piece of 7-Zip's progress output */
export function lastPercent(chunk: string): number | null {
  let pct: number | null = null;
  for (const m of chunk.matchAll(/(\d{1,3})%/g)) pct = Math.min(100, Number(m[1]));
  return pct;
}

export function failKind(text: string): FailKind {
  if (/wrong password|can ?not open encrypted archive|data error in encrypted file/i.test(text)) return "password";
  if (/not enough space|disk is full|there is not enough space/i.test(text)) return "space";
  if (/missing volume|unexpected end of (archive|data)|unavailable data|can ?not find volume/i.test(text)) return "missing";
  if (/can ?not open (the )?file as archive|is not archive|unsupported (method|archive)/i.test(text)) return "notArchive";
  return "other";
}

/** the line of 7-Zip's output worth showing, without its prefix */
export function errorLine(text: string): string {
  const lines = text.split(/\r?\n/).map((l) => l.replace(/[\b]+/g, "").trim()).filter(Boolean);
  const hit = lines.find((l) => /^(ERROR|Error|WARNING):/.test(l)) ?? lines.find((l) => /error/i.test(l)) ?? lines[lines.length - 1] ?? "";
  return hit.replace(/^(ERROR|Error|WARNING):\s*/, "").slice(0, 300);
}

export function run(
  exe: string,
  args: string[],
  opts: { signal?: AbortSignal; onOut?: (chunk: string) => void; cwd?: string } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let aborted = false;
    // no stdin: 7-Zip can never sit waiting for a typed answer
    const child = spawn(exe, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], cwd: opts.cwd });
    const kill = () => {
      aborted = true;
      child.kill();
    };
    if (opts.signal?.aborted) kill();
    opts.signal?.addEventListener("abort", kill, { once: true });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => {
      if (out.length < 4_000_000) out += c;
      opts.onOut?.(c);
    });
    child.stderr.on("data", (c: string) => {
      if (err.length < 200_000) err += c;
    });
    child.on("error", (e) => {
      err += String(e.message);
    });
    child.on("close", (code) => {
      opts.signal?.removeEventListener("abort", kill);
      resolve({ code: code ?? -1, out, err, aborted });
    });
  });
}

/** Windows' tar (libarchive): single ZIP/7z/RAR files, no passwords, no parts */
export function tarListArgs(file: string): string[] {
  return ["-tf", file];
}

export function tarExtractArgs(file: string, outDir: string): string[] {
  return ["-xf", file, "-C", outDir];
}
