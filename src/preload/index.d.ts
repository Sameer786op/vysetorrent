import type { VtApi } from "@shared/api";

declare global {
  interface Window {
    vt: VtApi;
  }
}

export {};
