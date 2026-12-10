// Talking to 7-Zip's command line (resources/7zip/7z.exe), and to Windows' own tar.exe when 7-Zip
// is missing. No Electron here, so the tests can drive the real 7z.exe.
import { spawn } from "node:child_process";

export interface Entry {
  path: string;
  size: number;
  folder: boolean;
  encrypted: boolean;
  /** where a zip entry starts in the file */
  offset?: number;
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

/** `overwrite`: files already there are replaced (otherwise the new one gets another name) */
export function extractArgs(file: string, outDir: string, password?: string, overwrite = false): string[] {
  // -bsp1: progress on stdout, -bso0: no other chatter there, errors stay on stderr
  return ["x", "-y", "-bb0", "-bsp1", "-bso0", "-sccUTF-8", overwrite ? "-aoa" : "-aou", `-p${password || NO_PASSWORD}`, `-o${outDir}`, "--", file];
}

/** unpacks only the files named in `list` (UTF-8, one path a line, as 7-Zip lists them; no
 * wildcards), replacing files already there */
export function extractListArgs(file: string, outDir: string, list: string, password?: string): string[] {
  return ["x", "-y", "-bb0", "-bsp1", "-bso0", "-sccUTF-8", "-scsUTF-8", "-spd", "-aoa", `-p${password || NO_PASSWORD}`, `-o${outDir}`, `-i@${list}`, "--", file];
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
        ...(cur.Offset !== undefined && cur.Offset !== "" ? { offset: Number(cur.Offset) } : {}),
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

/** lists an archive, reading 7-Zip's answer as it comes: a game with tens of thousands of files
 * lists far more than run() keeps */
export async function listEntries(seven: string, file: string, password: string | undefined, signal?: AbortSignal): Promise<RunResult & { entries: Entry[] }> {
  const entries: Entry[] = [];
  let rest = "";
  let block = "";
  const take = (lines: string[]) => {
    for (const line of lines) {
      // a new entry starts at its Path line (with or without a blank line before it)
      if ((line.trim() === "" || line.startsWith("Path = ")) && block) {
        entries.push(...parseSlt(block));
        block = "";
      }
      if (line.trim() !== "") block += line + "\n";
    }
  };
  const r = await run(seven, listArgs(file, password), {
    signal,
    keep: 64_000,
    onOut: (chunk) => {
      const lines = (rest + chunk).split(/\r?\n/);
      rest = lines.pop() ?? "";
      take(lines);
    },
  });
  take([rest, ""]);
  return { ...r, entries };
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
  opts: { signal?: AbortSignal; onOut?: (chunk: string) => void; cwd?: string; keep?: number } = {},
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
      if (out.length < (opts.keep ?? 4_000_000)) out += c;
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
