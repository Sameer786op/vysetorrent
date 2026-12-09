import { BrowserWindow } from "electron";

/** sends to every open window */
export function broadcast(channel: string, value: unknown): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send(channel, value);
  }
}
