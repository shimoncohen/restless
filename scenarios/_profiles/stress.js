import { ramp } from './_shared.js';

export default ({ rate, durationSec, latencyMs }) =>
  ramp({
    startRate: 0,
    steps: [[0.2, rate], [0.15, rate], [0.15, rate * 1.5], [0.15, rate * 1.5], [0.15, rate * 2], [0.1, rate * 2], [0.1, 0]],
    durationSec,
    latencyMs,
    peak: rate * 2,
  });
