export const calls = [];
// Answers for the next calls, in order: a status, or { status, body }; 200 once empty.
export const responses = [];
const record = (method) => (...args) => {
  calls.push({ method, args });
  const next = responses.length > 0 ? responses.shift() : 200;
  return { status: 200, timings: { duration: 12.5 }, ...(typeof next === 'object' ? next : { status: next }) };
};
export default {
  expectedStatuses: (...statuses) => ({ expectedStatuses: statuses }),
  get: record('GET'),
  head: record('HEAD'),
  post: record('POST'),
  request: (method, ...args) => record(method)(...args),
};
