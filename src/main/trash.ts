// "Remove and delete files" sends a torrent's files to the Recycle Bin instead of erasing them,
// so a slip of the mouse can be undone from the desktop.
import { existsSync, readdirSync, renameSync, rmdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { shell } from "electron";
import { log } from "./log";

/** the torrent's files as the engine names them, relative to its save folder */
export interface TrashPlan {
  /** whole items to send to the Recycle Bin */
  items: string[];
  /** folders to take away afterwards if they are left empty, deepest first */
  dirs: string[];
}

const norm = (p: string) => p.replace(/[\\/]+/g, "/");

/**
 * When every file sits under one top folder and that folder holds nothing else (`extra` lists what
 * else is in it, null when unknown), the folder goes in one piece. Otherwise each file goes on its
 * own and the folders they leave empty are tidied away. Nothing outside `savePath` is ever named.
 */
export function planTrash(savePath: string, files: string[], extra: string[] | null, partFile?: string): TrashPlan {
  const root = resolve(savePath);
  const inside = (p: string) => {
    const r = relative(root, p);
    return !!r && !r.startsWith("..") && !r.includes(":") && !r.startsWith(sep);
  };
  const rel = files.map(norm).filter((f) => f && !f.startsWith("/") && !f.split("/").includes(".."));
  const tops = new Set(rel.map((f) => f.split("/")[0]));
  const items: string[] = [];
  const dirs = new Set<string>();
  if (rel.length && tops.size === 1 && rel.every((f) => f.includes("/")) && extra !== null && extra.length === 0) {
    items.push(join(root, [...tops][0]));
  } else {
    for (const f of rel) {
      const full = join(root, f);
      items.push(full);
      let d = dirname(full);
      while (inside(d)) {
        dirs.add(d);
        d = dirname(d);
      }
    }
  }
  if (partFile) items.push(join(root, partFile));
  return {
    items: items.filter(inside),
    dirs: [...dirs].sort((a, b) => b.split(sep).length - a.split(sep).length),
  };
}

/** files under a folder that the torrent doesn't own (so the folder can't go in one piece) */
export function strangers(savePath: string, files: string[]): string[] | null {
  const rel = files.map(norm);
  const tops = new Set(rel.map((f) => f.split("/")[0]));
  if (tops.size !== 1) return null;
  const top = join(resolve(savePath), [...tops][0]);
  if (!existsSync(top) || !statSync(top).isDirectory()) return null;
  const own = new Set(rel.map((f) => f.toLowerCase()));
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 30 || out.length > 0) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else {
        const r = norm(relative(resolve(savePath), full)).toLowerCase();
        if (!own.has(r)) out.push(full);
      }
      if (out.length > 0) return;
    }
  };
  try {
    walk(top, 0);
  } catch {
    return null;
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** carries out a plan; files the engine still holds open get a few more tries */
export async function runTrash(plan: TrashPlan): Promise<{ failed: string[] }> {
  const failed: string[] = [];
  for (const item of plan.items) {
    if (!existsSync(item)) continue;
    let ok = false;
    for (let attempt = 0; attempt < 12 && !ok; attempt++) {
      try {
        // tests send things to a folder of their own instead of the real Recycle Bin
        if (process.env.VT_TRASH_DIR) renameSync(item, join(process.env.VT_TRASH_DIR, `${Date.now()}-${basename(item)}`));
        else await shell.trashItem(item);
        ok = true;
      } catch {
        await sleep(400);
      }
    }
    if (!ok) failed.push(item);
  }
  for (const d of plan.dirs) {
    try {
      if (existsSync(d) && readdirSync(d).length === 0) rmdirSync(d);
    } catch {
      /* not empty or still in use: leave it */
    }
  }
  if (failed.length) log(`recycle bin: ${failed.length} item(s) could not be moved`);
  return { failed };
}
