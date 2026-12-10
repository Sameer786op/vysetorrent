// Shapes shared by the main process, the preload and the window.
import type { UnpackSet } from "./archives";
import type { Trouble, TroubleSource } from "./trouble";

export type TorrentState =
  | "checking"
  | "metadata"
  | "pending"
  | "downloading"
  | "queued"
  | "paused"
  | "seeding"
  | "stopped"
  | "moving"
  | "error";

/** one torrent as the engine reports it every half second */
export interface Torrent {
  id: string;
  name: string;
  state: TorrentState;
  progress: number; // 0..1 of the whole torrent
  size: number; // bytes chosen to download
  done: number; // of those, bytes downloaded and checked
  total: number; // whole torrent, bytes
  files: number;
  down: number; // bytes/s
  up: number;
  seeds: number; // connected
  peers: number;
  seedsTotal: number; // in the swarm, -1 unknown
  peersTotal: number;
  uploaded: number;
  downloaded: number;
  added: number; // unix seconds
  completed: number;
  path: string;
  private: boolean;
  error: string;
  queue: number;
  hasMeta: boolean;
  incoming: boolean;
  connections: number;
  availability: number;
  complete: boolean;
  downLimit: number;
  upLimit: number;
  seedTime: number;
  activeTime: number;
  /** every source turned it away or can't be reached (only while nothing comes in) */
  trouble?: Trouble;
  /** web links of an unfinished download that failed, and what they answered */
  webFailed?: TroubleSource[];
}

export interface PortMap {
  ok: boolean;
  via: "upnp" | "natpmp";
  proto?: "tcp" | "udp";
  port?: number;
  error?: string;
}

export interface SessionInfo {
  down: number;
  up: number;
  downAll: number;
  upAll: number;
  dhtNodes: number;
  port: number;
  listening: boolean;
  incoming: boolean;
  peers: number;
  portmaps: PortMap[];
  listen: { ok?: boolean; port?: number; error?: string };
  profile: "tuned" | "default";
  /** the app-wide limits the engine has now, bytes/s (0 = none) */
  limits?: { down: number; up: number };
  /** what kind of internet address the router has (the app asks it over UPnP) */
  router?: RouterKind;
}

/** public: the router is on the internet. private: another router sits in front of it (double
 * NAT). cgnat: the provider shares one address between customers. unknown: no answer */
export type RouterKind = "public" | "private" | "cgnat" | "unknown";

export interface StatusBatch {
  torrents: Torrent[];
  session: SessionInfo | null;
  engine: EngineState;
}

export type EngineState =
  | { state: "starting" }
  | { state: "ready"; version: string; lt: string }
  | { state: "restarting"; reason: string; inMs: number }
  | { state: "failed"; reason: string };

export interface TorrentFile {
  i: number; // index inside the torrent (pad files are left out of lists, so it is not the list position)
  path: string;
  size: number;
  done?: number;
  prio?: number; // 0 skip, 1 low, 4 normal, 7 high
}

export interface Preview {
  ok: boolean;
  error?: string;
  id: string;
  name: string;
  magnet: boolean;
  total?: number;
  files: TorrentFile[] | null;
  private?: boolean;
  comment?: string;
  duplicate: boolean;
  /** already in the list: how many trackers and web links this file has that it hasn't */
  newLinks?: number;
}

export interface Peer {
  ip: string;
  port: number;
  client: string;
  down: number;
  up: number;
  progress: number;
  encrypted: boolean;
  utp: boolean;
  incoming: boolean;
  seed: boolean;
  from: string[];
}

export interface Tracker {
  url: string;
  tier: number;
  working: boolean;
  message: string;
  seeds: number;
  peers: number;
  fails: number;
  boost: boolean;
  verified: boolean;
}

export interface AddRequest {
  source: string; // magnet link or .torrent path
  path: string;
  priorities?: number[];
  pending?: boolean; // magnet: fetch the file list first, download nothing yet
  paused?: boolean;
}

export interface Reply {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

/** events the window hears besides the status stream */
export type TorrentEvent =
  | { type: "metadata"; id: string; name: string; total: number; files: TorrentFile[]; private: boolean; pending: boolean }
  | { type: "finished"; id: string; name: string; path: string }
  | { type: "error"; id: string; message: string }
  | { type: "moved"; id: string; path: string };

export interface LineSpeed {
  down: number; // bytes/s
  up: number;
  at: number; // ms since epoch
}

export interface Settings {
  downloadDir: string;
  /** show the Add window (files + folder) for every new torrent */
  askOnAdd: boolean;
  /** listening port; 0 = pick one on first start */
  port: number;
  /** add a daily list of working public trackers to public torrents */
  boostTrackers: boolean;
  /** cap upload at 80% of the measured line, so downloads keep their replies */
  autoTune: boolean;
  line: LineSpeed | null;
  /** downloads at once; the rest wait in a queue */
  maxActive: number;
  /** bytes/s, 0 = no cap */
  downLimit: number;
  upLimit: number;
  encryption: "prefer" | "require" | "off";
  closeToTray: boolean;
  notify: boolean;
  welcomed: boolean;
  /** benchmark only: plain libtorrent settings instead of ours */
  profile: "tuned" | "default";
  /** unpack ZIP, 7z and RAR files (parts too) when a download finishes */
  autoUnpack: boolean;
  /** after unpacking, the archives go to the Recycle Bin once seeding stops */
  deleteArchives: boolean;
  /** use the other limits (altDown/altUp) in the hours marked in week */
  schedule: boolean;
  /** 168 characters, one per hour from Monday 00:00: "1" = the other limits */
  week: string;
  /** bytes/s, 0 = no cap, in the scheduled hours */
  altDown: number;
  altUp: number;
  /** stop seeding at this share ratio; 0 = no ratio goal */
  seedRatio: number;
  /** stop seeding after this many hours; 0 = no time goal */
  seedHours: number;
}

export const DEFAULT_SETTINGS: Settings = {
  downloadDir: "",
  askOnAdd: true,
  port: 0,
  boostTrackers: true,
  autoTune: true,
  line: null,
  maxActive: 5,
  downLimit: 0,
  upLimit: 0,
  encryption: "prefer",
  closeToTray: true,
  notify: true,
  welcomed: false,
  profile: "tuned",
  autoUnpack: true,
  deleteArchives: false,
  schedule: false,
  week: "0".repeat(168),
  altDown: 0,
  altUp: 0,
  seedRatio: 0,
  seedHours: 0,
};

/** what the app remembers per torrent, beside the engine's own resume data */
export interface TorrentNote {
  notified?: boolean;
  /** started again by hand after its seeding goal: seeds until stopped by hand */
  keepSeeding?: boolean;
  /** with no room to unpack its zip and the zip's files side by side, unpack it in place */
  inPlace?: boolean;
}

export interface Data {
  notes: Record<string, TorrentNote>;
  boost: { list: string[]; at: number } | null;
  /** archives found in each torrent and how unpacking them went */
  unpack: Record<string, UnpackSet[]>;
}

export const DEFAULT_DATA: Data = { notes: {}, boost: null, unpack: {} };

export interface AppInfo {
  version: string;
  packaged: boolean;
  engine: EngineState;
  downloads: string;
}

export interface UpdateState {
  status: "off" | "idle" | "checking" | "latest" | "downloading" | "ready" | "error";
  version: string;
  next?: string;
  percent?: number;
  checkedAt?: number;
  error?: string;
}
