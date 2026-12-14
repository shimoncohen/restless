import { ramp } from './_shared.js';

export default ({ rate, durationSec, latencyMs }) =>
  ramp({ startRate: 0, steps: [[0.1, rate], [0.8, rate], [0.1, 0]], durationSec, latencyMs, peak: rate });
