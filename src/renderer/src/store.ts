import { create } from "zustand";
import type { Toast } from "@shared/api";
import type { UnpackSet } from "@shared/archives";
import type { SpaceProblem } from "@shared/space";
import { cantStart } from "@shared/trouble";
import type { EngineState, SessionInfo, Settings, Torrent, UpdateState } from "@shared/types";

export type Filter = "all" | "downloading" | "seeding" | "done" | "paused" | "problems";
export type Page = "downloads" | "settings";

export interface Sample {
  down: number;
  up: number;
}

/** how many half-second samples the graphs keep (2 minutes) */
export const HISTORY = 240;

export function category(t: Torrent): Exclude<Filter, "all"> {
  if (cantStart(t)) return "problems";
  switch (t.state) {
    case "error":
      return "problems";
    case "seeding":
      return "seeding";
    case "stopped":
      return "done";
    case "paused":
      return "paused";
    default:
      return t.complete ? "seeding" : "downloading";
  }
}

interface State {
  settings: Settings | null;
  torrents: Torrent[];
  session: SessionInfo | null;
  engine: EngineState;
  startedAt: number;
  history: Sample[];
  per: Record<string, Sample[]>;
  page: Page;
  filter: Filter;
  search: string;
  selected: string | null;
  adding: { key: number; source: string | null }[];
  removing: string[] | null;
  toasts: (Toast & { key: number })[];
  /** archives in each torrent and how unpacking them went */
  unpack: Record<string, UnpackSet[]>;
  /** the locked archive the password window asks about */
  asking: { id: string; key: string } | null;
  /** new versions from GitHub */
  update: UpdateState | null;
  /** downloads that won't fit on their drive, or won't have room to unpack */
  space: Record<string, SpaceProblem>;
  /** downloads whose zip unpacks in place when there's no room otherwise */
  inPlace: string[];
}

export const useApp = create<State>(() => ({
  settings: null,
  torrents: [],
  session: null,
  engine: { state: "starting" },
  startedAt: Date.now(),
  history: [],
  per: {},
  page: "downloads",
  filter: "all",
  search: "",
  selected: null,
  adding: [],
  removing: null,
  toasts: [],
  unpack: {},
  asking: null,
  update: null,
  space: {},
  inPlace: [],
}));

const push = (list: Sample[], s: Sample): Sample[] => {
  const next = list.length >= HISTORY ? list.slice(list.length - HISTORY + 1) : list.slice();
  next.push(s);
  return next;
};

let toastKey = 0;
let addKey = 0;

export const actions = {
  status(torrents: Torrent[], session: SessionInfo | null, engine: EngineState): void {
    const st = useApp.getState();
    let down = 0;
    let up = 0;
    const per: Record<string, Sample[]> = {};
    for (const t of torrents) {
      down += t.down;
      up += t.up;
      per[t.id] = push(st.per[t.id] ?? [], { down: t.down, up: t.up });
    }
    const selected = st.selected && torrents.some((t) => t.id === st.selected) ? st.selected : null;
    useApp.setState({ torrents, session, engine, per, selected, history: push(st.history, { down, up }) });
  },
  go(page: Page): void {
    useApp.setState({ page });
  },
  filter(filter: Filter): void {
    useApp.setState({ filter, page: "downloads" });
  },
  select(id: string | null): void {
    useApp.setState({ selected: id });
  },
  /** opens the Add window; with no source it asks for one */
  add(source: string | null): void {
    useApp.setState((s) => ({ adding: [...s.adding, { key: ++addKey, source }] }));
  },
  doneAdding(key: number): void {
    useApp.setState((s) => ({ adding: s.adding.filter((a) => a.key !== key) }));
  },
  askRemove(ids: string[] | null): void {
    useApp.setState({ removing: ids && ids.length ? ids : null });
  },
  toast(t: Toast): void {
    const key = ++toastKey;
    useApp.setState((s) => ({ toasts: [...s.toasts.filter((x) => !t.id || x.id !== t.id), { ...t, key }].slice(-4) }));
    setTimeout(() => actions.dismiss(key), t.ttl ?? (t.tone === "bad" ? 7000 : 4200));
  },
  dismiss(key: number): void {
    useApp.setState((s) => ({ toasts: s.toasts.filter((t) => t.key !== key) }));
  },
  askPassword(id: string, key?: string): void {
    const sets = useApp.getState().unpack[id] ?? [];
    const set = key ? sets.find((s) => s.key === key) : sets.find((s) => s.state === "password");
    useApp.setState({ asking: set ? { id, key: set.key } : null });
  },
  closePassword(): void {
    useApp.setState({ asking: null });
  },
  async setSettings(patch: Partial<Settings>): Promise<void> {
    const s = await window.vt.settings.set(patch);
    useApp.setState({ settings: s });
  },
};

let started = false;

/** wires the store to the main process once */
export function connect(): void {
  if (started) return;
  started = true;
  void window.vt.settings.get().then((settings) => useApp.setState({ settings }));
  window.vt.settings.onChange((settings) => useApp.setState({ settings }));
  window.vt.torrents.onStatus((b) => actions.status(b.torrents, b.session, b.engine));
  void window.vt.unpack.get().then((unpack) => useApp.setState({ unpack }));
  window.vt.unpack.onUpdate((unpack) => useApp.setState({ unpack }));
  window.vt.app.onToast((t) => actions.toast(t));
  void window.vt.update.get().then((update) => useApp.setState({ update }));
  void window.vt.space.get().then((space) => useApp.setState({ space }));
  window.vt.space.onChange((space) => useApp.setState({ space }));
  void window.vt.inPlace.get().then((inPlace) => useApp.setState({ inPlace }));
  window.vt.inPlace.onChange((inPlace) => useApp.setState({ inPlace }));
  window.vt.update.onChange((update) => useApp.setState({ update }));
  window.vt.app.onAdd((source) => actions.add(source));
  window.vt.app.onNavigate((to) => {
    if (to === "add") actions.add(null);
    else if (to.startsWith("torrent:")) {
      const id = to.slice(8);
      useApp.setState({ page: "downloads", filter: "all", selected: id });
      // a locked archive waiting in it: ask for the password straight away
      if (useApp.getState().unpack[id]?.some((s) => s.state === "password")) actions.askPassword(id);
    }
  });
  window.vt.app.ready();
}
