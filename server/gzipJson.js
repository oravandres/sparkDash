import zlib from "node:zlib";

const MIN_BYTES = 1024;
const GZIP_LEVEL = 4;

/** Route-scoped middleware negotiating async gzip for 200 GET/HEAD res.json replies without caching. */
export function createJsonGzipMiddleware({ minBytes = MIN_BYTES, level = GZIP_LEVEL } = {}) {
  return function gzipJsonMiddleware(req, res, next) {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    const origSend = res.send.bind(res);
    res.send = function sendMaybeGzip(body) {
      res.send = origSend;
      const contentType = res.get("Content-Type");
      if (
        res.headersSent ||
        res.statusCode !== 200 ||
        typeof body !== "string" ||
        typeof contentType !== "string" ||
        contentType.split(";", 1)[0].trim().toLowerCase() !== "application/json" ||
        res.getHeader("Content-Encoding") ||
        /(?:^|,)\s*no-transform\s*(?:,|$)/i.test(String(res.getHeader("Cache-Control") || "")) ||
        (body.length < minBytes && Buffer.byteLength(body, "utf8") < minBytes)
      ) return origSend(body);

      res.vary("Accept-Encoding");
      if (!req.get("accept-encoding")?.trim() || req.acceptsEncodings("gzip", "identity") !== "gzip") {
        return origSend(body);
      }

      const rawBuf = Buffer.from(body, "utf8");
      const etagFn = req.app.get("etag fn");
      const etag = res.get("ETag") || (typeof etagFn === "function" ? etagFn(rawBuf) : "");
      if (typeof etag === "string" && etag) res.setHeader("ETag", etag.startsWith("W/") ? etag : `W/${etag}`);
      if (req.fresh) return origSend(rawBuf);

      let closed = false;
      const onClose = () => { closed = !res.writableFinished; };
      res.once("close", onClose);
      zlib.gzip(rawBuf, { level }, (err, compressed) => {
        res.off("close", onClose);
        if (closed || res.headersSent || res.writableEnded || res.destroyed || res.socket?.destroyed) return;
        try {
          if (!/;\s*charset\s*=/i.test(contentType)) res.setHeader("Content-Type", `${contentType}; charset=utf-8`);
          if (err) return origSend(rawBuf);
          res.setHeader("Content-Encoding", "gzip");
          origSend(compressed);
        } catch {
          if (!res.destroyed) res.destroy();
        }
      });
      return res;
    };
    next();
  };
}
