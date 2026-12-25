import zlib from 'node:zlib';

const COMPRESSIBLE_RE =
  /^(application\/(json|javascript)|text\/(html|css|plain|javascript)|image\/svg\+xml)\b/i;
const MIN_COMPRESS_BYTES = 256;

/**
 * Lightweight gzip middleware for HTTP JSON and static responses using Node zlib.
 * Does not affect WebSocket upgrade requests.
 */
export function gzipMiddleware(req, res, next) {
  const accept = req.headers['accept-encoding'] || '';
  if (!/\bgzip\b/i.test(accept) || req.method === 'HEAD') {
    return next();
  }

  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  const chunks = [];

  res.write = (chunk, encoding) => {
    if (chunk !== undefined && chunk !== null) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
    }
    return true;
  };

  res.end = (chunk, encoding, callback) => {
    if (typeof chunk === 'function') {
      callback = chunk;
      chunk = undefined;
    } else if (typeof encoding === 'function') {
      callback = encoding;
      encoding = undefined;
    }

    if (chunk !== undefined && chunk !== null) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
    }

    const body = Buffer.concat(chunks);
    const contentType = String(res.getHeader('Content-Type') || '');
    const alreadyEncoded = Boolean(res.getHeader('Content-Encoding'));

    res.write = origWrite;
    res.end = origEnd;

    if (!alreadyEncoded && body.length >= MIN_COMPRESS_BYTES && COMPRESSIBLE_RE.test(contentType)) {
      const compressed = zlib.gzipSync(body);
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', compressed.length);
      return origEnd(compressed, callback);
    }

    if (body.length > 0 && !res.headersSent) {
      res.setHeader('Content-Length', body.length);
    }
    return origEnd(body, callback);
  };

  return next();
}
