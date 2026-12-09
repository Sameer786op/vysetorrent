// The tray icon: Vyse Torrent keeps downloading with its window closed. The tooltip shows the
// speeds; a click brings the window back.
import { Menu, Tray, nativeImage, type NativeImage } from "electron";
import { speed } from "@shared/format";

function trayImage(path: string): NativeImage {
  const source = nativeImage.createFromPath(path);
  const image = source.resize({ width: 16, height: 16, quality: "best" });
  image.addRepresentation({ scaleFactor: 2, buffer: source.resize({ width: 32, height: 32, quality: "best" }).toPNG() });
  return image;
}

interface TrayOptions {
  icon: string;
  show(): void;
  pauseAll(): void;
  resumeAll(): void;
  add(): void;
  quit(): void;
}

export class AppTray {
  private tray: Tray | null = null;
  private tip = "";

  constructor(private readonly o: TrayOptions) {}

  create(): void {
    if (this.tray) return;
    this.tray = new Tray(trayImage(this.o.icon));
    this.tray.setToolTip("Vyse Torrent");
    this.tray.on("click", () => this.o.show());
    this.tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "Open Vyse Torrent", click: () => this.o.show() },
        { label: "Add a torrent…", click: () => this.o.add() },
        { type: "separator" },
        { label: "Pause all", click: () => this.o.pauseAll() },
        { label: "Resume all", click: () => this.o.resumeAll() },
        { type: "separator" },
        { label: "Quit", click: () => this.o.quit() },
      ]),
    );
  }

  update(down: number, up: number, active: number): void {
    if (!this.tray) return;
    const tip = active > 0 ? `Vyse Torrent\n↓ ${speed(down)}  ↑ ${speed(up)}\n${active} downloading` : `Vyse Torrent\n↑ ${speed(up)}`;
    if (tip !== this.tip) {
      this.tip = tip;
      this.tray.setToolTip(tip);
    }
  }

  destroy(): void {
    this.tray?.destroy();
    this.tray = null;
  }
}
