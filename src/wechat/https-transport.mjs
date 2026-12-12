import https from 'node:https';
import { Readable } from 'node:stream';

// Node's native HTTPS client uses the same TLS and DNS path as the protocol
// sockets. It avoids the fetch/Undici handshake timeout seen on the cloud host.
export function requestHttpsResponse(value, { method = 'GET', headers, body, signal } = {}) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const request = https.request(value, { method, headers: Object.fromEntries(new Headers(headers)), signal }, response => {
      try {
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (Array.isArray(value)) for (const item of value) responseHeaders.append(name, item);
          else if (value !== undefined) responseHeaders.append(name, value);
        }
        const hasBody = method !== 'HEAD' && ![204, 205, 304].includes(response.statusCode);
        const responseBody = hasBody ? Readable.toWeb(response, { strategy: { size: chunk => chunk.byteLength } }) : null;
        if (!hasBody) response.resume();
        resolve(new Response(responseBody, { status: response.statusCode, statusText: response.statusMessage, headers: responseHeaders }));
      } catch (error) {
        reject(error);
        response.destroy();
      }
    });
    request.once('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}
