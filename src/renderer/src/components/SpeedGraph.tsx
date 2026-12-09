import { useId, useMemo } from "react";
import { HISTORY, type Sample } from "@/store";

/** a smooth path through points (Catmull-Rom made into Bézier curves) */
function smooth(points: Array<[number, number]>): string {
  if (points.length < 2) return "";
  let d = `M${points[0][0].toFixed(1)},${points[0][1].toFixed(1)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i - 1] ?? points[i];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[i + 2] ?? p2;
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    const c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    const c2y = p2[1] - (p3[1] - p1[1]) / 6;
    d += ` C${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  return d;
}

/** download as a filled holo area, upload as a thin line; newest on the right */
export function SpeedGraph({ samples, height = 64, className, grid }: { samples: Sample[]; height?: number; className?: string; grid?: boolean }) {
  const id = useId().replace(/:/g, "");
  const W = 300;
  const H = height;
  const { down, up, area } = useMemo(() => {
    // average pairs of samples so the line stays calm at 2 Hz
    const s = samples.slice(-HISTORY);
    const max = Math.max(64 * 1024, ...s.map((x) => Math.max(x.down, x.up))) * 1.15;
    const step = W / (HISTORY - 1);
    const off = HISTORY - s.length;
    const y = (v: number) => H - 2 - (v / max) * (H - 6);
    const pd: Array<[number, number]> = s.map((x, i) => [(i + off) * step, y(x.down)]);
    const pu: Array<[number, number]> = s.map((x, i) => [(i + off) * step, y(x.up)]);
    const dd = smooth(pd);
    const a = pd.length > 1 ? `${dd} L${pd[pd.length - 1][0].toFixed(1)},${H} L${pd[0][0].toFixed(1)},${H} Z` : "";
    return { down: dd, up: smooth(pu), area: a };
  }, [samples, H]);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className={className} style={{ height }} aria-hidden>
      <defs>
        <linearGradient id={`fill-${id}`} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stopColor="#6f8dff" stopOpacity="0.45" />
          <stop offset="1" stopColor="#b45cff" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={`line-${id}`} x1="0" x2="1" y1="0" y2="0">
          <stop offset="0" stopColor="#48f5ff" />
          <stop offset="0.5" stopColor="#6f8dff" />
          <stop offset="1" stopColor="#b45cff" />
        </linearGradient>
      </defs>
      {grid &&
        [0.25, 0.5, 0.75].map((g) => <line key={g} x1="0" x2={W} y1={H * g} y2={H * g} stroke="rgb(255 255 255 / 0.05)" strokeWidth="1" vectorEffect="non-scaling-stroke" />)}
      {area && <path d={area} fill={`url(#fill-${id})`} />}
      {down && <path d={down} fill="none" stroke={`url(#line-${id})`} strokeWidth="1.8" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />}
      {up && <path d={up} fill="none" stroke="#ff62c9" strokeOpacity="0.85" strokeWidth="1.2" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />}
    </svg>
  );
}
