import { useCallback, useEffect, useRef, useState } from 'react';

export interface Loaded<T> {
  data: T | undefined;
  error: string | undefined;
  reload: () => void;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

interface Keyed<T> {
  key: string;
  data?: T;
  error?: string;
}

/** The state of another key is stale: never show it, not even for the render before the effect runs. */
export function loadedFor<T>(state: Keyed<T>, key: string): { data: T | undefined; error: string | undefined } {
  return state.key === key ? { data: state.data, error: state.error } : { data: undefined, error: undefined };
}

/** Loads once per change of `key`; the same key's data stays visible while a reload runs. */
export function useLoad<T>(load: () => Promise<T>, key: string): Loaded<T> {
  const [state, setState] = useState<Keyed<T>>({ key });
  const [tick, setTick] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    let cancelled = false;
    loadRef
      .current()
      .then((value) => {
        if (!cancelled) setState({ key, data: value });
      })
      .catch((err: unknown) => {
        if (!cancelled) setState((prev) => ({ key, data: prev.key === key ? prev.data : undefined, error: messageOf(err) }));
      });
    return () => {
      cancelled = true;
    };
  }, [key, tick]);

  return { ...loadedFor(state, key), reload: useCallback(() => setTick((n) => n + 1), []) };
}

/** Loads now and every `ms` until `done(data)` is true; a failed poll keeps the last data and shows the error. */
export function usePoll<T>(load: () => Promise<T>, ms: number, done: (data: T) => boolean, key: string): Omit<Loaded<T>, 'reload'> {
  const [state, setState] = useState<Keyed<T>>({ key });
  const loadRef = useRef(load);
  const doneRef = useRef(done);
  loadRef.current = load;
  doneRef.current = done;

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = (): void => {
      loadRef
        .current()
        .then((value) => {
          if (cancelled) return;
          setState({ key, data: value });
          if (!doneRef.current(value)) timer = setTimeout(tick, ms);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          setState((prev) => ({ key, data: prev.key === key ? prev.data : undefined, error: messageOf(err) }));
          timer = setTimeout(tick, ms);
        });
    };
    tick();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key, ms]);

  return loadedFor(state, key);
}

export function useNow(ms: number, enabled: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms, enabled]);
  return now;
}
