import https from 'node:https';

// Node's native HTTPS client uses the same TLS and DNS path as the protocol
// sockets. It avoids the fetch/Undici handshake timeout seen on the cloud host.
export function requestHttpsResponse(value, { method = 'GET', headers = {}, body, signal } = {}) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const request = https.request(value, { method, headers: Object.fromEntries(headers), signal }, response => {
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        if (Array.isArray(value)) for (const item of value) responseHeaders.append(name, item);
        else if (value !== undefined) responseHeaders.append(name, value);
      }

      const responseBody = [204, 304].includes(response.statusCode) ? null : new ReadableStream({
        start(controller) {
          response.on('data', chunk => controller.enqueue(new Uint8Array(chunk)));
          response.on('end', () => controller.close());
          response.on('error', error => controller.error(error));
        },
        cancel() { response.destroy(); },
      });

      resolve(new Response(responseBody, { status: response.statusCode, statusText: response.statusMessage, headers: responseHeaders }));
    });
    request.once('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}
