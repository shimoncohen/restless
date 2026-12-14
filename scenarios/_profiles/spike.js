import { ramp } from './_shared.js';

export default ({ rate, durationSec, latencyMs }) => {
  const base = Math.max(1, Math.round(rate * 0.1));
  return ramp({
    startRate: base,
    steps: [[0.3, base], [0.05, rate], [0.2, rate], [0.05, base], [0.4, base]],
    durationSec,
    latencyMs,
    peak: rate,
  });
};
