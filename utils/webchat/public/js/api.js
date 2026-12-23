// Fetch API client + real-time Server-Sent Events (/api/events) manager

export async function api(path, opts = {}) {
  const r = await fetch(path, { credentials: 'same-origin', ...opts });
  if (r.status === 401) {
    window.location.replace('/login');
    throw new Error('unauthorized');
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new Error(data.error || `Request failed (${r.status})`);
  }
  return data;
}

export function postJson(path, body) {
  return api(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function createEventStream(handlers = {}) {
  let es = null;
  let retryMs = 1000;
  let retryTimer = null;
  let stopped = false;

  function setStatus(open) {
    if (typeof handlers.onConnection === 'function') handlers.onConnection(open);
  }

  function connect() {
    if (stopped || typeof window.EventSource !== 'function') return;
    if (es) { try { es.close(); } catch (_) {} }
    clearTimeout(retryTimer);

    es = new EventSource('/api/events');
    es.onopen = () => {
      retryMs = 1000;
      setStatus(true);
    };
    es.onerror = () => {
      setStatus(false);
      if (es) { try { es.close(); } catch (_) {} es = null; }
      if (!stopped) {
        retryTimer = setTimeout(connect, retryMs);
        retryMs = Math.min(retryMs * 2, 15000);
      }
    };

    for (const type of ['message', 'chats', 'presence', 'calls', 'updates', 'status']) {
      es.addEventListener(type, (ev) => {
        let payload = {};
        try { payload = JSON.parse(ev.data || '{}'); } catch (_) {}
        if (typeof handlers[type] === 'function') handlers[type](payload);
      });
    }
  }

  function stop() {
    stopped = true;
    clearTimeout(retryTimer);
    if (es) { try { es.close(); } catch (_) {} es = null; }
    setStatus(false);
  }

  return { connect, stop };
}
