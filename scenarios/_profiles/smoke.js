import { constant } from './_shared.js';

export default ({ rate, durationSec, latencyMs }) => constant(Math.min(rate, 2), durationSec, latencyMs);
