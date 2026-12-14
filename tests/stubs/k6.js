export function check(val, sets) {
  return Object.values(sets).every((fn) => fn(val));
}
export default {
  // k6 stops the test here; throwing does the same for the caller.
  test: {
    abort(reason) {
      throw new Error(`aborted: ${reason}`);
    },
  },
};
export function sleep() {}
