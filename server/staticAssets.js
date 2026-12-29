import express from "express";
import path from "path";

const HASHED_ASSET_RE = /^\/assets\/[A-Za-z0-9_][A-Za-z0-9_-]*-[A-Za-z0-9_-]{8,32}\.(?:js|css)$/;
const MAX_CACHED_DIRS = 8;

export function createStaticAssetsMiddleware(dir) {
  const resolvedDir = path.resolve(dir);
  const assetsPrefix = `${path.join(resolvedDir, "assets")}${path.sep}`;
  const gzipStatic = express.static(resolvedDir, {
    acceptRanges: false,
    index: false,
    redirect: false,
    setHeaders(res, filePath) {
      res.vary("Accept-Encoding");
      res.setHeader("Content-Encoding", "gzip");
      res.type(filePath.endsWith(".css.gz") ? ".css" : ".js");
    },
  });
  const rawStatic = express.static(resolvedDir, {
    setHeaders(res, filePath) {
      if (filePath.startsWith(assetsPrefix) && HASHED_ASSET_RE.test(`/assets/${filePath.slice(assetsPrefix.length)}`)) {
        res.vary("Accept-Encoding");
      }
    },
  });

  return function staticAssetsMiddleware(req, res, next) {
    const canGzip =
      (req.method === "GET" || req.method === "HEAD") &&
      !req.headers.range &&
      HASHED_ASSET_RE.test(req.path) &&
      Boolean(req.get("accept-encoding")?.trim()) &&
      req.acceptsEncodings("gzip", "identity") === "gzip";
    if (!canGzip) return rawStatic(req, res, next);

    const originalUrl = req.url;
    req.url = `${req.path}.gz`;
    try {
      gzipStatic(req, res, (err) => {
        req.url = originalUrl;
        if (err) {
          if (!res.headersSent) res.removeHeader("Content-Encoding");
          return next(err);
        }
        return rawStatic(req, res, next);
      });
    } finally {
      req.url = originalUrl;
    }
  };
}

export function createFrontendStaticMiddleware(resolveDir) {
  const staticByDir = new Map();
  return function frontendStaticMiddleware(req, res, next) {
    const dir = resolveDir();
    if (!dir) return next();
    if (!staticByDir.has(dir)) {
      if (staticByDir.size >= MAX_CACHED_DIRS) staticByDir.clear();
      staticByDir.set(dir, createStaticAssetsMiddleware(dir));
    }
    return staticByDir.get(dir)(req, res, next);
  };
}
