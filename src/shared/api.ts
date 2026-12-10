// What the window can ask of the main process (window.vt, set up by the preload).
import type {
  AddRequest,
  AppInfo,
  LineSpeed,
  UpdateState,
  Peer,
  Preview,
  Reply,
  Settings,
  StatusBatch,
  TorrentEvent,
  TorrentFile,
  Tracker,
} from "./types";
import type { UnpackSet } from "./archives";
import type { SpaceProblem } from "./space";

export interface LineProgress {
  phase: "down" | "up" | "done";
  rate: number; // bytes/s so far
  pct: number; // 0..100
}

export interface Toast {
  id?: string;
  title: string;
  body?: string;
  tone?: "good" | "bad" | "info";
  /** how long it stays, ms (default: a few seconds) */
  ttl?: number;
  /** a button on it; "update" restarts into a downloaded update */
  action?: { label: string; run: "update" };
}

export interface VtApi {
  app: {
    info(): Promise<AppInfo>;
    /** the window is drawn and listening: sources waiting since start can come now */
    ready(): void;
    /** a magnet link or .torrent file to add (from Windows, the tray, or a second start) */
    onAdd(listener: (source: string) => void): () => void;
    onNavigate(listener: (page: string) => void): () => void;
    onToast(listener: (t: Toast) => void): () => void;
    /** register as the handler for magnet links and .torrent files */
    setHandler(): Promise<Reply>;
  };
  settings: {
    get(): Promise<Settings>;
    set(patch: Partial<Settings>): Promise<Settings>;
    onChange(listener: (s: Settings) => void): () => void;
  };
  torrents: {
    onStatus(listener: (s: StatusBatch) => void): () => void;
    onEvent(listener: (e: TorrentEvent) => void): () => void;
    preview(source: string): Promise<Preview>;
    add(req: AddRequest): Promise<Reply & { id?: string; duplicate?: boolean }>;
    confirm(id: string, path: string, priorities: number[] | null): Promise<Reply>;
    /** a fresh .torrent or magnet for a download already in the list: it takes the new trackers
     * and web links and carries on with what it has */
    refresh(source: string): Promise<Reply & { id?: string; name?: string; trackers?: number; web?: number }>;
    pause(ids: string[]): Promise<Reply>;
    resume(ids: string[], force?: boolean): Promise<Reply>;
    remove(ids: string[], deleteFiles: boolean): Promise<Reply>;
    recheck(ids: string[]): Promise<Reply>;
    reannounce(ids: string[]): Promise<Reply>;
    files(id: string): Promise<Reply & { files: TorrentFile[] | null }>;
    setFiles(id: string, priorities: number[]): Promise<Reply>;
    peers(id: string): Promise<Reply & { peers: Peer[] }>;
    trackers(id: string): Promise<Reply & { trackers: Tracker[] }>;
    /** this torrent's own limits, bytes/s (0 = none); the app-wide ones still apply */
    limits(ids: string[], limits: { down?: number; up?: number }): Promise<Reply>;
    pauseAll(): Promise<Reply>;
    resumeAll(): Promise<Reply>;
  };
  unpack: {
    get(): Promise<Record<string, UnpackSet[]>>;
    onUpdate(listener: (all: Record<string, UnpackSet[]>) => void): () => void;
    /** look for archives in a torrent now and unpack what's there (failed ones are tried again) */
    check(id: string): Promise<Reply & { sets?: number }>;
    password(id: string, key: string, password: string): Promise<Reply>;
    again(id: string, key: string): Promise<Reply>;
    skip(id: string, key: string): Promise<Reply>;
  };
  inPlace: {
    /** downloads whose zip unpacks in place when there's no room otherwise */
    get(): Promise<string[]>;
    set(id: string, on: boolean): Promise<Reply>;
    onChange(listener: (ids: string[]) => void): () => void;
  };
  space: {
    /** downloads that won't fit on their drive (or won't have room to unpack), by id */
    get(): Promise<Record<string, SpaceProblem>>;
    onChange(listener: (all: Record<string, SpaceProblem>) => void): () => void;
    /** free bytes on the drive of a folder (null: unknown) */
    free(dir: string): Promise<{ free: number | null; drive: string }>;
  };
  update: {
    get(): Promise<UpdateState>;
    /** look on GitHub now */
    check(): void;
    /** restart into the downloaded version */
    install(): void;
    onChange(listener: (s: UpdateState) => void): () => void;
  };
  line: {
    test(): Promise<Reply & { line?: LineSpeed }>;
    onProgress(listener: (p: LineProgress) => void): () => void;
  };
  dialog: {
    pickFolder(start?: string): Promise<string | null>;
    pickTorrent(): Promise<string[]>;
  };
  shell: {
    open(path: string): Promise<void>;
    reveal(path: string): void;
    external(url: string): void;
    copy(text: string): void;
  };
  pathForFile(file: File): string;
}
