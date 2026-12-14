import { constant } from './_shared.js';

export default ({ rate, durationSec, latencyMs }) => constant(rate, durationSec, latencyMs);
