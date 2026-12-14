import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { describe, it, expect, vi } from 'vitest';
import { MAX_CONCURRENT_UPLOADS, limitConcurrentUploads } from '../../../src/results/routes/uploadSlots';

const arrive = (handler: ReturnType<typeof limitConcurrentUploads>): { res: EventEmitter; next: ReturnType<typeof vi.fn> } => {
  const res = new EventEmitter();
  const next = vi.fn();
  handler({} as Request, res as unknown as Response, next);
  return { res, next };
};

describe('limitConcurrentUploads', () => {
  it('should let the limit through at once and makes the next upload wait until one finishes', () => {
    const handler = limitConcurrentUploads();
    const running = Array.from({ length: MAX_CONCURRENT_UPLOADS }, () => arrive(handler));

    expect(running.every((r) => r.next.mock.calls.length === 1)).toBe(true);

    const fifth = arrive(handler);

    expect(fifth.next).not.toHaveBeenCalled();

    running[0]?.res.emit('close');

    expect(fifth.next).toHaveBeenCalledTimes(1);
  });

  it('should free the slot when nobody is waiting', () => {
    const handler = limitConcurrentUploads(1);
    const first = arrive(handler);
    first.res.emit('close');

    expect(arrive(handler).next).toHaveBeenCalledTimes(1);
  });
});
