import { existsSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { static as serveStatic, type RequestHandler } from 'express';

// The same relative path holds from src (tests, ts runners) and from dist.
const DEFAULT_UI_DIR = resolve(__dirname, '../../../frontend/dist');

// A path under one of these is the API's, so the HTML fallback never answers it.
const API_PREFIXES = /^\/(runs|environments|scenarios|repos|profiles|docs|liveness|metrics)(\/|$)/;

export function staticUi(dir = process.env.RESTLESS_UI_DIR ?? DEFAULT_UI_DIR): RequestHandler[] {
  const index = join(dir, 'index.html');
  if (!existsSync(index)) {
    return [];
  }
  const fallback: RequestHandler = (req, res, next) => {
    // A bare `*/*` (script, image, curl) must not get the page for a missing file.
    const wantsPage = req.headers.accept?.includes('text/html') === true;
    if (req.method !== 'GET' || API_PREFIXES.test(req.path) || req.path.startsWith('/assets/') || extname(req.path) !== '' || !wantsPage) {
      next();
      return;
    }
    res.sendFile(index, { headers: { 'Cache-Control': 'no-cache' } });
  };
  const files = serveStatic(dir, {
    index: false,
    setHeaders: (res, file) => {
      res.setHeader(
        'Cache-Control',
        file === index ? 'no-cache' : file.startsWith(join(dir, 'assets') + sep) ? 'public, max-age=31536000, immutable' : 'no-cache'
      );
    },
  });
  return [files, fallback];
}
