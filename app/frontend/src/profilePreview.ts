export interface PreviewItem {
  profile: string;
  rate: number;
  durationSec: number;
}

interface Shape {
  start: number;
  /** [share of the duration, rate at its end] */
  steps: [number, number][];
  /** Ramp stages round their targets; a constant rate is used as given. */
  constant?: boolean;
}

// Must match the shapes in scenarios/_profiles/*.js.
const SHAPES: Record<string, (rate: number) => Shape> = {
  smoke: (r) => ({ start: Math.min(r, 2), steps: [[1, Math.min(r, 2)]], constant: true }),
  soak: (r) => ({ start: r, steps: [[1, r]], constant: true }),
  load: (r) => ({ start: 0, steps: [[0.1, r], [0.8, r], [0.1, 0]] }),
  stress: (r) => ({ start: 0, steps: [[0.2, r], [0.15, r], [0.15, r * 1.5], [0.15, r * 1.5], [0.15, r * 2], [0.1, r * 2], [0.1, 0]] }),
  spike: (r) => {
    const base = Math.max(1, Math.round(r * 0.1));
    return { start: base, steps: [[0.3, base], [0.05, r], [0.2, r], [0.05, base], [0.4, base]] };
  },
  breakpoint: (r) => ({ start: 0, steps: [[1, r]] }),
};

// Same rounding as splitSeconds in scenarios/_profiles/_shared.js: whole seconds, at least 1, summing to the duration.
function splitSeconds(durationSec: number, shares: number[]): number[] {
  const raw = shares.map((f) => durationSec * f);
  const out = raw.map((r) => Math.max(1, Math.floor(r)));
  let diff = durationSec - out.reduce((a, b) => a + b, 0);
  const byRemainder = raw.map((_, i) => i).sort((a, b) => (raw[b]! - Math.floor(raw[b]!)) - (raw[a]! - Math.floor(raw[a]!)) || a - b);
  for (let k = 0; diff > 0; k = (k + 1) % out.length, diff--) out[byRemainder[k]!]! += 1;
  for (; diff < 0; diff++) out[out.indexOf(Math.max(...out))]! -= 1;
  return out;
}

function corners({ profile, rate, durationSec }: PreviewItem): [number, number][] | undefined {
  const shape = SHAPES[profile]?.(rate);
  if (!shape) return undefined;
  const seconds = shape.constant ? [Math.max(1, Math.round(durationSec))] : splitSeconds(durationSec, shape.steps.map(([share]) => share));
  const out: [number, number][] = [[0, shape.start]];
  let t = 0;
  shape.steps.forEach(([, target], i) => {
    t += seconds[i]!;
    out.push([t, shape.constant ? target : Math.round(target)]);
  });
  return out;
}

function rateAt(points: [number, number][], t: number, side: 'before' | 'after'): number {
  const end = points[points.length - 1]?.[0] ?? 0;
  if (t < 0 || t > end || (t === 0 && side === 'before') || (t === end && side === 'after')) return 0;
  for (let i = 1; i < points.length; i++) {
    const [t0, r0] = points[i - 1] as [number, number];
    const [t1, r1] = points[i] as [number, number];
    if (t <= t1) return t1 === t0 ? r1 : r0 + ((r1 - r0) * (t - t0)) / (t1 - t0);
  }
  return 0;
}

export interface Preview {
  /** The summed rate of all items, which start together; a jump shows as two points at the same time. */
  points: { t: number; rate: number }[];
  /** As the API counts it: the sum of each item's highest rate; an item with an unknown profile counts as its rate. */
  peak: number;
  /** Profiles with no known shape; points is empty when there are any. */
  unknownProfiles: string[];
  durationSec: number;
}

export function previewLoad(items: PreviewItem[]): Preview | undefined {
  if (items.length === 0 || items.some((i) => !(i.rate > 0) || !(i.durationSec > 0))) return undefined;
  const shapes = items.map(corners);
  const unknownProfiles = items.filter((_, i) => shapes[i] === undefined).map((i) => i.profile);
  const peak = items.reduce((sum, item, i) => sum + (shapes[i] ? Math.max(...shapes[i]!.map(([, r]) => r)) : item.rate), 0);
  if (unknownProfiles.length > 0) return { points: [], peak, unknownProfiles, durationSec: Math.max(...items.map((i) => i.durationSec)) };
  const all = shapes as [number, number][][];
  const times = [...new Set(all.flatMap((s) => s.map(([t]) => t)))].sort((a, b) => a - b);
  const points: Preview['points'] = [];
  for (const t of times) {
    const before = all.reduce((sum, s) => sum + rateAt(s, t, 'before'), 0);
    const after = all.reduce((sum, s) => sum + rateAt(s, t, 'after'), 0);
    points.push({ t, rate: before });
    if (after !== before) points.push({ t, rate: after });
  }
  return {
    points,
    peak,
    unknownProfiles,
    durationSec: Math.max(...all.map((s) => s[s.length - 1]![0])),
  };
}
