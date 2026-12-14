import type { RequestHandler } from 'express';

// Each slot can hold a whole file in memory, so memory use is bounded by this times results.maxUploadMb.
const MAX_CONCURRENT_UPLOADS = 4;

// A request waits for a slot rather than being refused; the slot is freed when its response ends or the connection drops.
const limitConcurrentUploads = (max = MAX_CONCURRENT_UPLOADS): RequestHandler => {
  let active = 0;
  const waiting: (() => void)[] = [];

  const release = (): void => {
    const next = waiting.shift();
    if (next) next();
    else active--;
  };

  return (_req, res, next) => {
    const start = (): void => {
      res.once('close', release);
      next();
    };
    if (active < max) {
      active++;
      start();
    } else {
      waiting.push(start);
    }
  };
};

export { MAX_CONCURRENT_UPLOADS, limitConcurrentUploads };
