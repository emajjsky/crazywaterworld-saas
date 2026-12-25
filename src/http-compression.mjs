import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

const compress = promisify(gzip);
const minBytes = 1024;

export function acceptsGzip(req) {
  const encodings = String(req.headers['accept-encoding'] ?? '').toLowerCase().split(',');
  let wildcard = false;
  for (const encoding of encodings) {
    const [name, ...params] = encoding.split(';').map(part => part.trim());
    const quality = params.find(param => /^q\s*=/.test(param));
    const q = quality === undefined ? 1 : Number(quality.split('=')[1]);
    const acceptable = q > 0 && q <= 1;
    if (name === 'gzip') return acceptable;
    if (name === '*') wildcard = acceptable;
  }
  return wildcard;
}

export function varyEncoding(vary) {
  if (!vary) return 'Accept-Encoding';
  if (String(vary).split(',').some(value => /^(\*|accept-encoding)$/i.test(value.trim()))) return vary;
  return `${vary}, Accept-Encoding`;
}

export async function sendText(req, res, status, headers, text) {
  const size = Buffer.isBuffer(text) ? text.length : Buffer.byteLength(text);
  let body = text;
  if (size >= minBytes) {
    headers.vary = varyEncoding(headers.vary);
    if (acceptsGzip(req)) {
      body = await compress(text, { level: 1 }).catch(() => text);
      if (body !== text) headers['content-encoding'] = 'gzip';
    }
  }
  if (res.destroyed || res.writableEnded) return;
  headers['content-length'] = body === text ? size : body.length;
  res.writeHead(status, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}
