const VU_HEADROOM = 1.5;
const MAX_VU_FACTOR = 4;

export function vus(rate, latencyMs) {
  const pre = Math.max(1, Math.ceil((rate * latencyMs) / 1000 * VU_HEADROOM));
  return { preAllocatedVUs: pre, maxVUs: pre * MAX_VU_FACTOR };
}

export const secs = (n) => `${Math.max(1, Math.round(n))}s`;

export function constant(rate, durationSec, latencyMs) {
  return { executor: 'constant-arrival-rate', rate, timeUnit: '1s', duration: secs(durationSec), ...vus(rate, latencyMs) };
}

// Sums exactly to durationSec only when durationSec >= the number of stages.
function splitSeconds(durationSec, fractions) {
  const raw = fractions.map((f) => durationSec * f);
  const out = raw.map((r) => Math.max(1, Math.floor(r)));
  let diff = durationSec - out.reduce((a, b) => a + b, 0);
  const byRemainder = raw.map((r, i) => i).sort((a, b) => (raw[b] - Math.floor(raw[b])) - (raw[a] - Math.floor(raw[a])) || a - b);
  for (let k = 0; diff > 0; k = (k + 1) % out.length, diff--) out[byRemainder[k]] += 1;
  for (; diff < 0; diff++) out[out.indexOf(Math.max(...out))] -= 1;
  return out;
}

export function ramp({ startRate, steps, durationSec, latencyMs, peak }) {
  return {
    executor: 'ramping-arrival-rate',
    startRate,
    timeUnit: '1s',
    stages: splitSeconds(durationSec, steps.map(([fraction]) => fraction)).map((sec, i) => {
      const [, target] = steps[i];
      return { duration: `${sec}s`, target: Math.round(target) };
    }),
    ...vus(peak, latencyMs),
  };
}
