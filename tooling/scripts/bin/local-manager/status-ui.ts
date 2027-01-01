const STATUS_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Returns true for reserved loopback hostnames that serve the status UI. */
export function isStatusHost(hostname: string): boolean {
    return STATUS_HOSTS.has(hostname);
}

/** Returns true when a socket remote address originates from loopback. */
export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
    if (!remoteAddress) return false;
    return (
        remoteAddress === '127.0.0.1' ||
        remoteAddress === '::1' ||
        remoteAddress === '::ffff:127.0.0.1'
    );
}

/** Serializes JSON safely for embedding inside an inline `<script>` tag. */
function safeInlineJson(value: unknown): string {
    return JSON.stringify(value)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

/** Returns a minimal, zero-dependency live HTML list of running routes. */
export function renderStatusHtml({
    initialData,
    notFoundHost,
}: { initialData?: object; notFoundHost?: string } = {}) {
    const bootData = safeInlineJson(initialData ?? null);
    const bootHost = safeInlineJson(notFoundHost ?? null);
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>local-manager</title>
<style>
:root {
  color-scheme: light dark;
  --bg: #f6f7f9;
  --surface: #fff;
  --hover: #f0f2f5;
  --border: #e2e5ea;
  --text: #14171a;
  --muted: #656d76;
  --accent: #0969da;
  --ok: #1a7f37;
  --warn: #9a6700;
  --bad: #cf222e;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1117;
    --surface: #161b22;
    --hover: #1c222b;
    --border: #2a313c;
    --text: #e6edf3;
    --muted: #8b949e;
    --accent: #58a6ff;
    --ok: #3fb950;
    --warn: #d29922;
    --bad: #f85149;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 40px 20px;
  font-family: var(--sans);
  background: var(--bg);
  color: var(--text);
}
main { max-width: 560px; margin: 0 auto; }
header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 4px;
}
h1 { margin: 0; font-size: 1.05rem; font-weight: 600; }
.live {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 0.78rem;
  font-family: var(--mono);
  color: var(--muted);
}
.dot { width: 7px; height: 7px; border-radius: 50%; background: var(--muted); }
.dot.ok { background: var(--ok); }
.dot.bad { background: var(--bad); }
.sub {
  margin: 0 0 18px;
  font-size: 0.8rem;
  font-family: var(--mono);
  color: var(--muted);
}
.banner {
  margin-bottom: 14px;
  padding: 9px 12px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--warn) 45%, var(--border));
  background: color-mix(in srgb, var(--warn) 10%, var(--surface));
  font-size: 0.84rem;
}
.banner.ready {
  border-color: color-mix(in srgb, var(--ok) 45%, var(--border));
  background: color-mix(in srgb, var(--ok) 10%, var(--surface));
}
.banner strong { font-family: var(--mono); }
.banner a { color: var(--accent); text-decoration: none; font-family: var(--mono); }
.banner a:hover { text-decoration: underline; }
.list {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  overflow: hidden;
}
a.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 15px;
  border-bottom: 1px solid var(--border);
  text-decoration: none;
  color: var(--accent);
  font-family: var(--mono);
  font-size: 0.86rem;
}
a.row:last-child { border-bottom: none; }
a.row:hover { background: var(--hover); }
.host { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.port { color: var(--muted); flex-shrink: 0; }
.empty {
  padding: 28px 16px;
  text-align: center;
  color: var(--muted);
  font-size: 0.85rem;
}
</style>
</head>
<body>
<main>
  <header>
    <h1>local-manager</h1>
    <div class="live"><span id="dot" class="dot"></span><span id="conn">connecting</span></div>
  </header>
  <p id="sub" class="sub"></p>
  <div id="banner" class="banner" hidden></div>
  <div id="list" class="list"><div class="empty">Loading…</div></div>
</main>
<script>
(() => {
  const INITIAL_DATA = ${bootData};
  const NOT_FOUND_HOST = ${bootHost};

  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };

  const render = (data) => {
    const p = data.proxy || {};
    const routes = data.routes || [];

    const parts = [p.mode || 'local'];
    if (p.mode === 'local' && p.mdns === 'active') parts.push('mdns');
    parts.push(routes.length + ' running');
    document.getElementById('sub').textContent = parts.join(' · ');

    const banner = document.getElementById('banner');
    if (NOT_FOUND_HOST) {
      const match = routes.find((r) => r.hostname === NOT_FOUND_HOST);
      banner.hidden = false;
      if (match) {
        banner.className = 'banner ready';
        const link = el('a', '', 'open');
        link.href = match.url;
        banner.replaceChildren(
          el('strong', '', NOT_FOUND_HOST),
          document.createTextNode(' is live · '),
          link,
        );
      } else {
        banner.className = 'banner';
        banner.replaceChildren(
          document.createTextNode('No route for '),
          el('strong', '', NOT_FOUND_HOST),
        );
      }
    } else {
      banner.hidden = true;
    }

    const list = document.getElementById('list');
    if (!routes.length) {
      list.replaceChildren(el('div', 'empty', 'No running processes.'));
      return;
    }
    const rows = routes.map((r) => {
      const a = el('a', 'row');
      a.href = r.url;
      a.target = '_blank';
      a.rel = 'noreferrer';
      a.append(
        el('span', 'host', r.hostname),
        el('span', 'port', ':' + r.port),
      );
      return a;
    });
    list.replaceChildren(...rows);
  };

  const setConn = (ok, text) => {
    document.getElementById('dot').className = 'dot ' + (ok ? 'ok' : 'bad');
    document.getElementById('conn').textContent = text;
  };

  if (INITIAL_DATA) render(INITIAL_DATA);

  const es = new EventSource('/__events');
  es.onopen = () => setConn(true, 'live');
  es.onmessage = (evt) => {
    try { render(JSON.parse(evt.data)); } catch {}
  };
  es.onerror = () => setConn(false, 'reconnecting');
})();
</script>
</body>
</html>
`;
}
