const FLUSH_INTERVAL_MS = 2000;
const FLUSH_THRESHOLD = 50;
const MAX_QUEUE = 500;
const REQUEST_TIMEOUT_MS = 5000;

export function createLogSink(url) {
  if (!url) return null;
  let queue = [];
  let timer = null;
  let flushing = false;
  let closed = false;

  async function flush() {
    if (flushing || queue.length === 0) return;
    flushing = true;
    const entries = queue;
    queue = [];
    try {
      await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entries }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      // 日志上报失败不影响挂机；丢弃本批，避免无限堆积
    } finally {
      flushing = false;
    }
  }

  function schedule() {
    if (timer || closed) return;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, FLUSH_INTERVAL_MS);
    timer.unref?.();
  }

  return {
    push(entry) {
      if (closed) return;
      queue.push(entry);
      if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
      if (queue.length >= FLUSH_THRESHOLD) void flush();
      else schedule();
    },
    async close() {
      closed = true;
      if (timer) clearTimeout(timer);
      await flush();
    },
  };
}