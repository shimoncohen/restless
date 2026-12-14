export default {
  scenario: { name: undefined },
  vu: { idInTest: 1 },
  // k6 stops the test here; throwing does the same for the caller.
  test: {
    abort(reason) {
      throw new Error(`aborted: ${reason}`);
    },
  },
};
