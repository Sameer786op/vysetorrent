// Draws the Vyse Torrent icon (a holo arrow dropping into a tray, on the Vyse dark plate) and writes
// build/icon.png (installer, .exe, window and tray). Run with Electron for a real canvas: npm run icons
import { app, BrowserWindow } from "electron";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");

// runs in the page
function draw(size) {
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const g = c.getContext("2d");
  const k = size / 1024;
  g.scale(k, k);
  const rr = (x, y, w, h, r) => {
    g.beginPath();
    g.moveTo(x + r, y);
    g.arcTo(x + w, y, x + w, y + h, r);
    g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r);
    g.arcTo(x, y, x + w, y, r);
    g.closePath();
  };
  // plate
  rr(36, 36, 952, 952, 220);
  const bg = g.createLinearGradient(0, 36, 0, 988);
  bg.addColorStop(0, "#1d2050");
  bg.addColorStop(1, "#08080f");
  g.fillStyle = bg;
  g.fill();
  g.save();
  g.clip();
  const glow = g.createRadialGradient(512, 640, 30, 512, 640, 520);
  glow.addColorStop(0, "rgba(120, 110, 255, 0.45)");
  glow.addColorStop(0.55, "rgba(60, 160, 255, 0.12)");
  glow.addColorStop(1, "rgba(60, 120, 255, 0)");
  g.fillStyle = glow;
  g.fillRect(0, 0, 1024, 1024);
  g.restore();
  // the holo ramp along the shape
  const holo = g.createLinearGradient(250, 180, 780, 860);
  holo.addColorStop(0, "#48f5ff");
  holo.addColorStop(0.35, "#6f8dff");
  holo.addColorStop(0.65, "#b45cff");
  holo.addColorStop(1, "#ff62c9");
  const arrow = new Path2D("M512 196 V560 M346 402 L512 568 L678 402");
  const tray = new Path2D("M262 640 V714 A96 96 0 0 0 358 810 H666 A96 96 0 0 0 762 714 V640");
  g.lineCap = "round";
  g.lineJoin = "round";
  for (const p of [arrow, tray]) {
    // glow (blur in canvas ignores the transform, so scale it by hand)
    g.save();
    g.shadowColor = "rgba(110, 160, 255, 0.9)";
    g.shadowBlur = 54 * k;
    g.lineWidth = 92;
    g.strokeStyle = holo;
    g.stroke(p);
    g.restore();
    g.lineWidth = 92;
    g.strokeStyle = holo;
    g.stroke(p);
    // a bright core
    g.lineWidth = 26;
    g.strokeStyle = "rgba(255, 255, 255, 0.55)";
    g.stroke(p);
  }
  return c.toDataURL("image/png");
}

app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
  await w.loadURL("about:blank");
  const url = await w.webContents.executeJavaScript(`(${draw.toString()})(1024)`);
  mkdirSync(join(root, "build"), { recursive: true });
  writeFileSync(join(root, "build", "icon.png"), Buffer.from(url.split(",")[1], "base64"));
  console.log("wrote build/icon.png");
  app.quit();
});
