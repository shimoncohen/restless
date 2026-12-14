import { ramp } from './_shared.js';

export default ({ rate, durationSec, latencyMs }) =>
  ramp({ startRate: 0, steps: [[1, rate]], durationSec, latencyMs, peak: rate });
