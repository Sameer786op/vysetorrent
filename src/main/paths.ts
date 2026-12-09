// Imported first by index.ts: a test run gets its own profile folder (VT_USER_DATA) before
// anything reads userData or takes the single-instance lock, so it never meets the real app.
import { app } from "electron";

if (process.env.VT_USER_DATA) app.setPath("userData", process.env.VT_USER_DATA);
app.setName("Vyse Torrent");
if (!process.env.VT_USER_DATA && !app.getPath("userData").endsWith("Vyse Torrent")) {
  app.setPath("userData", app.getPath("appData") + "\\Vyse Torrent");
}
