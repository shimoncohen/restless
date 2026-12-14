// k6's SharedArray gives only length, [i] and for-of, and every [i] is a fresh copy; this keeps to that so the code under test cannot lean on more.
const arrays = new Map();
export const reads = [];

export class SharedArray {
  constructor(name, init) {
    if (!arrays.has(name)) arrays.set(name, init().map((item) => JSON.stringify(item)));
    const stored = arrays.get(name);
    return new Proxy(this, {
      get(_, prop) {
        if (prop === 'length') return stored.length;
        if (prop === Symbol.iterator) return function* () { for (const s of stored) yield JSON.parse(s); };
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          reads.push(`${name}[${prop}]`);
          return stored[prop] === undefined ? undefined : JSON.parse(stored[prop]);
        }
        return undefined;
      },
    });
  }
}

export const resetShared = () => {
  arrays.clear();
  reads.length = 0;
};
