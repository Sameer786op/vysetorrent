import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from "electron";
import type { LineProgress, Toast, VtApi } from "@shared/api";
import { IPC } from "@shared/ipc";
import type { UnpackSet } from "@shared/archives";
import type { SpaceProblem } from "@shared/space";
import type { Settings, StatusBatch, TorrentEvent, UpdateState } from "@shared/types";

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
  const wrapped = (_event: IpcRendererEvent, value: T) => listener(value);
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
}

const api: VtApi = {
  app: {
    info: () => ipcRenderer.invoke(IPC.appInfo),
    ready: () => ipcRenderer.send(IPC.appReady),
    onAdd: (listener) => subscribe<string>(IPC.addOpen, listener),
    onNavigate: (listener) => subscribe<string>(IPC.navigate, listener),
    onToast: (listener) => subscribe<Toast>(IPC.toast, listener),
    setHandler: () => ipcRenderer.invoke(IPC.setHandler),
  },
  settings: {
    get: () => ipcRenderer.invoke(IPC.settingsGet),
    set: (patch) => ipcRenderer.invoke(IPC.settingsSet, patch),
    onChange: (listener) => subscribe<Settings>(IPC.settingsChanged, listener),
  },
  torrents: {
    onStatus: (listener) => subscribe<StatusBatch>(IPC.status, listener),
    onEvent: (listener) => subscribe<TorrentEvent>(IPC.event, listener),
    preview: (source) => ipcRenderer.invoke(IPC.preview, source),
    add: (req) => ipcRenderer.invoke(IPC.add, req),
    confirm: (id, path, priorities) => ipcRenderer.invoke(IPC.confirm, id, path, priorities),
    refresh: (source) => ipcRenderer.invoke(IPC.refresh, source),
    pause: (ids) => ipcRenderer.invoke(IPC.pause, ids),
    resume: (ids, force) => ipcRenderer.invoke(IPC.resume, ids, force),
    remove: (ids, deleteFiles) => ipcRenderer.invoke(IPC.remove, ids, deleteFiles),
    recheck: (ids) => ipcRenderer.invoke(IPC.recheck, ids),
    reannounce: (ids) => ipcRenderer.invoke(IPC.reannounce, ids),
    limits: (ids, limits) => ipcRenderer.invoke(IPC.limits, ids, limits),
    files: (id) => ipcRenderer.invoke(IPC.files, id),
    setFiles: (id, priorities) => ipcRenderer.invoke(IPC.setFiles, id, priorities),
    peers: (id) => ipcRenderer.invoke(IPC.peers, id),
    trackers: (id) => ipcRenderer.invoke(IPC.trackers, id),
    pauseAll: () => ipcRenderer.invoke(IPC.pauseAll),
    resumeAll: () => ipcRenderer.invoke(IPC.resumeAll),
  },
  unpack: {
    get: () => ipcRenderer.invoke(IPC.unpackGet),
    onUpdate: (listener) => subscribe<Record<string, UnpackSet[]>>(IPC.unpackUpdate, listener),
    check: (id) => ipcRenderer.invoke(IPC.unpackCheck, id),
    password: (id, key, password) => ipcRenderer.invoke(IPC.unpackPassword, id, key, password),
    again: (id, key) => ipcRenderer.invoke(IPC.unpackAgain, id, key),
    skip: (id, key) => ipcRenderer.invoke(IPC.unpackSkip, id, key),
  },
  inPlace: {
    get: () => ipcRenderer.invoke(IPC.inPlaceGet),
    set: (id, on) => ipcRenderer.invoke(IPC.inPlaceSet, id, on),
    onChange: (listener) => subscribe<string[]>(IPC.inPlace, listener),
  },
  space: {
    get: () => ipcRenderer.invoke(IPC.spaceGet),
    onChange: (listener) => subscribe<Record<string, SpaceProblem>>(IPC.space, listener),
    free: (dir) => ipcRenderer.invoke(IPC.spaceFree, dir),
  },
  update: {
    get: () => ipcRenderer.invoke(IPC.updateGet),
    check: () => ipcRenderer.send(IPC.updateCheck),
    install: () => ipcRenderer.send(IPC.updateInstall),
    onChange: (listener) => subscribe<UpdateState>(IPC.update, listener),
  },
  line: {
    test: () => ipcRenderer.invoke(IPC.lineTest),
    onProgress: (listener) => subscribe<LineProgress>(IPC.lineProgress, listener),
  },
  dialog: {
    pickFolder: (start) => ipcRenderer.invoke(IPC.pickFolder, start),
    pickTorrent: () => ipcRenderer.invoke(IPC.pickTorrent),
  },
  shell: {
    open: (path) => ipcRenderer.invoke(IPC.open, path),
    reveal: (path) => ipcRenderer.send(IPC.reveal, path),
    external: (url) => ipcRenderer.send(IPC.external, url),
    copy: (text) => ipcRenderer.send(IPC.copy, text),
  },
  pathForFile: (file) => webUtils.getPathForFile(file),
};

contextBridge.exposeInMainWorld("vt", api);
