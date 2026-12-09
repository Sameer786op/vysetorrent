/** the Vyse Torrent mark: a holo drop falling into a tray, drawn in code so it stays sharp */
export function Mark({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden>
      <defs>
        <linearGradient id="vt-mark" x1="8" y1="6" x2="56" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#48f5ff" />
          <stop offset="0.35" stopColor="#6f8dff" />
          <stop offset="0.65" stopColor="#b45cff" />
          <stop offset="1" stopColor="#ff62c9" />
        </linearGradient>
      </defs>
      <rect x="2" y="2" width="60" height="60" rx="18" fill="#111113" stroke="url(#vt-mark)" strokeOpacity="0.55" strokeWidth="1.5" />
      <path d="M32 12 v24 m-11 -10 l11 11 l11 -11" fill="none" stroke="url(#vt-mark)" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M16 42 v4 a6 6 0 0 0 6 6 h20 a6 6 0 0 0 6 -6 v-4" fill="none" stroke="url(#vt-mark)" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
