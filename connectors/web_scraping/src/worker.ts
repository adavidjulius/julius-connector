import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const MAX_BODY = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function validatePublicUrl(raw: string): URL {
  const u = new URL(raw);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`Unsupported protocol: ${u.protocol}`);
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const loopback = h === 'localhost' || h === '127.0.0.1' || h === '::1';
  if (loopback) return u;
  const ip = h.startsWith('::ffff:') ? h.slice(7) : h;
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  const blockedIp = m
    ? (() => {
        const [a, b] = [Number(m[1]), Number(m[2])];
        return a === 0 || a === 10 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
      })()
    : ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd');
  if (blockedIp || h === 'metadata.google.internal' || h === 'metadata' || h.endsWith('.internal') || h.endsWith('.local') || h === '0.0.0.0' || h === '::') {
    throw new Error(`Blocked internal/metadata host: ${u.hostname}`);
  }
  return u;
}

const decodeEntities = (s: string): string =>
  s.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/gi, "'")
   .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
   .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));

const stripNoise = (html: string): string =>
  html.replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>|<!--[\s\S]*?-->/gi, ' ');

const toCleanText = (html: string): string =>
  decodeEntities(stripNoise(html).replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|blockquote|br|header|footer|main)\b[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' '))
    .replace(/[ \t]+/g, ' ').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z0-9_:-]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (let m: RegExpExecArray | null; (m = re.exec(raw)) !== null; ) attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  return attrs;
}

function innerHtmlBalanced(html: string, tag: string, start: number): string {
  if (VOID_TAGS.has(tag)) return '';
  const re = new RegExp(`<(\\/?)${tag}\\b[^>]*>`, 'gi');
  re.lastIndex = start;
  for (let depth = 1, m: RegExpExecArray | null; (m = re.exec(html)) !== null; ) {
    if (m[1] === '/') { if (--depth === 0) return html.slice(start, m.index); }
    else if (!m[0].endsWith('/>')) depth += 1;
  }
  return '';
}

interface HtmlMatch { attrs: Record<string, string>; innerHtml: string; text: string; }

function matchSingle(html: string, sel: string): HtmlMatch[] {
  let rem = sel.trim();
  const reqAttrs: Array<{ name: string; value?: string }> = [];
  rem = rem.replace(/\[([^\]]+)\]/g, (_, expr: string) => {
    const eq = expr.indexOf('=');
    reqAttrs.push(eq === -1 ? { name: expr.trim().toLowerCase() } : { name: expr.slice(0, eq).trim().toLowerCase(), value: expr.slice(eq + 1).trim().replace(/^["']|["']$/g, '') });
    return '';
  });
  let reqId = '', reqClass = '', tagPat = '[a-zA-Z][a-zA-Z0-9:-]*';
  rem = rem.replace(/#([a-zA-Z0-9_-]+)/, (_, v: string) => { reqId = v; return ''; });
  rem = rem.replace(/\.([a-zA-Z0-9_-]+)/, (_, v: string) => { reqClass = v; return ''; });
  if (/^[a-zA-Z][a-zA-Z0-9-]*$/.test(rem.trim())) tagPat = rem.trim().toLowerCase();

  const out: HtmlMatch[] = [];
  const re = new RegExp(`<(${tagPat})\\b([^>]*)>`, 'gi');
  for (let m: RegExpExecArray | null; (m = re.exec(html)) !== null && out.length < 200; ) {
    const tag = m[1].toLowerCase();
    const attrs = parseAttrs(m[2] || '');
    if (reqId && attrs.id !== reqId) continue;
    if (reqClass && !(attrs.class || '').split(/\s+/).includes(reqClass)) continue;
    if (reqAttrs.some((a) => !(a.name in attrs) || (a.value !== undefined && attrs[a.name] !== a.value))) continue;
    const innerHtml = innerHtmlBalanced(html, tag, m.index + m[0].length);
    out.push({ attrs, innerHtml, text: toCleanText(innerHtml) });
  }
  return out;
}

function querySelectorAll(html: string, spec: string): { items: HtmlMatch[]; attrName?: string } {
  const clean = stripNoise(html);
  let attrName: string | undefined;
  const items: HtmlMatch[] = [];
  for (const part of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    const at = part.lastIndexOf('@');
    const sel = at > 0 && at < part.length - 1 ? ((attrName = part.slice(at + 1).trim().toLowerCase()), part.slice(0, at).trim()) : part;
    const chain = (sel.match(/(?:\[[^\]]+\]|[^\s>])+/g) ?? []);
    const first = chain[0];
    if (!first) continue;
    let cur = matchSingle(clean, first);
    for (let i = 1; i < chain.length && cur.length; i++) {
      const step = chain[i];
      if (step) cur = cur.flatMap((p) => matchSingle(p.innerHtml, step)).slice(0, 200);
    }
    items.push(...cur);
  }
  return { items, attrName };
}

async function fetchPage(rawUrl: string): Promise<{ finalUrl: string; status: number; contentType: string; body: string }> {
  let url = validatePublicUrl(rawUrl).toString();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const resp = await fetch(url, {
        headers: { 'User-Agent': 'Julius-WebScraping/1.0', Accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8' },
        redirect: 'manual',
        signal: ctrl.signal,
      });
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get('location');
        await resp.body?.cancel().catch(() => {});
        if (!loc || hop === MAX_REDIRECTS) throw new Error(!loc ? `HTTP ${resp.status} missing Location` : `Max redirects (${MAX_REDIRECTS})`);
        url = validatePublicUrl(new URL(loc, url).toString()).toString();
        continue;
      }
      const ct = resp.headers.get('content-type') || '';
      if (ct && !/text\/|html|json|xml|javascript/i.test(ct)) {
        await resp.body?.cancel().catch(() => {});
        return { finalUrl: resp.url || url, status: resp.status, contentType: ct, body: `[Binary content omitted: ${ct}]` };
      }
      const cl = Number(resp.headers.get('content-length') || 0);
      if (cl > MAX_BODY) throw new Error(`Response ${cl} bytes exceeds ${MAX_BODY} limit`);
      const chunks: Uint8Array[] = [];
      let total = 0;
      const reader = resp.body?.getReader();
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            if ((total += value.byteLength) > MAX_BODY) { await reader.cancel().catch(() => {}); throw new Error(`Response exceeds ${MAX_BODY} bytes`); }
            chunks.push(value);
          }
        }
      }
      const body = reader ? Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8') : await resp.text();
      return { finalUrl: resp.url || url, status: resp.status, contentType: ct, body };
    }
    throw new Error('Redirect failure');
  } finally {
    clearTimeout(timer);
  }
}

function metaAndLinks(html: string, baseUrl: string): { title: string; links: string[] } {
  const title = toCleanText(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
  const links: string[] = [];
  const re = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  for (let m: RegExpExecArray | null; (m = re.exec(html)) !== null && links.length < 100; ) {
    const raw = (m[1] || m[2] || '').trim();
    if (!raw || /^(?:#|javascript:|mailto:)/i.test(raw)) continue;
    try {
      const u = new URL(raw, baseUrl);
      u.hash = '';
      if ((u.protocol === 'http:' || u.protocol === 'https:') && !links.includes(u.toString())) links.push(u.toString());
    } catch { /* ignore */ }
  }
  return { title, links };
}

const HANDLERS: Record<string, (args: Record<string, any>) => Promise<{ output: string; data: unknown }>> = {
  scrape_url: async (args) => {
    const url = String(args.url || '').trim();
    if (!url) throw new Error('scrape_url requires url');
    const maxChars = Math.min(40000, Math.max(200, Number(args.max_chars || 12000)));
    const page = await fetchPage(url);
    const { title, links } = metaAndLinks(page.body, page.finalUrl);
    const sel = typeof args.selector === 'string' ? args.selector.trim() : '';
    const rawText = sel ? querySelectorAll(page.body, sel).items.map((i) => i.text).filter(Boolean).join('\n\n') : toCleanText(page.body);
    const text = rawText.length > maxChars ? rawText.slice(0, maxChars) + '\n... [truncated]' : rawText;
    return {
      output: `URL: ${page.finalUrl}\nStatus: ${page.status}\nTitle: ${title || '(none)'}\n\n${text}`,
      data: { url: page.finalUrl, status: page.status, contentType: page.contentType, title, text, links: links.slice(0, 25) },
    };
  },
  extract_dom: async (args) => {
    const url = String(args.url || '').trim();
    if (!url || !args.selectors || typeof args.selectors !== 'object' || Array.isArray(args.selectors)) {
      throw new Error('extract_dom requires url and selectors map');
    }
    const page = await fetchPage(url);
    const extracted: Record<string, string[]> = {};
    for (const [k, s] of Object.entries(args.selectors)) {
      const { items, attrName } = querySelectorAll(page.body, String(s));
      extracted[k] = items.map((i) => (attrName ? i.attrs[attrName] || '' : i.text)).filter(Boolean);
    }
    const data = { url: page.finalUrl, status: page.status, extracted };
    return { output: JSON.stringify(data, null, 2), data };
  },
  crawl_site: async (args) => {
    const root = validatePublicUrl(String(args.url || '').trim());
    root.hash = '';
    const maxPages = Math.min(20, Math.max(1, Number(args.max_pages || 5)));
    const maxDepth = Math.min(3, Math.max(0, Number(args.max_depth || 1)));
    const visited = new Set<string>();
    const queue = [{ url: root.toString(), depth: 0 }];
    const pages: Array<{ url: string; depth: number; status: number; title: string; excerpt: string }> = [];
    while (queue.length && pages.length < maxPages) {
      const cur = queue.shift()!;
      if (visited.has(cur.url)) continue;
      visited.add(cur.url);
      try {
        const fetched = await fetchPage(cur.url);
        const { title, links } = metaAndLinks(fetched.body, fetched.finalUrl);
        pages.push({ url: fetched.finalUrl, depth: cur.depth, status: fetched.status, title, excerpt: toCleanText(fetched.body).slice(0, 600) });
        if (cur.depth < maxDepth) {
          links.forEach((l) => { try { const p = new URL(l); p.hash = ''; if (p.origin === root.origin && !visited.has(p.toString())) queue.push({ url: p.toString(), depth: cur.depth + 1 }); } catch { /* */ } });
        }
      } catch (err) {
        pages.push({ url: cur.url, depth: cur.depth, status: 0, title: 'Error', excerpt: String(err) });
      }
    }
    const data = { root: root.toString(), crawled: pages.length, pages };
    return { output: JSON.stringify(data, null, 2), data };
  },
};

const send = (p: Record<string, unknown>, cb?: () => void) => process.stdout.write(`${JSON.stringify(p)}\n`, cb);
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  void (async () => {
    let req: { id?: string; method?: string; tool?: string; args?: any; params?: any } = {};
    try { req = JSON.parse(trimmed); } catch (e) { send({ id: '', ok: false, error: `Invalid NDJSON: ${String(e)}` }); return; }
    if (req.method === 'ping') return send({ id: req.id, ok: true, output: 'pong', data: { status: 'ok' } });
    if (req.method === 'list_tools') {
      const m = JSON.parse(readFileSync(new URL('../connector.json', import.meta.url), 'utf8'));
      const tools = m.capabilities?.tools ?? m.tools ?? [];
      return send({ id: req.id, ok: true, output: `${tools.length} tool(s)`, data: { tools } });
    }
    if (req.method === 'shutdown') return send({ id: req.id, ok: true, output: 'bye' }, () => { rl.close(); process.exit(0); });
    if (req.method === 'call_tool') {
      const name = String(req.tool || req.params?.name || req.params?.tool || '');
      const fn = HANDLERS[name];
      if (!fn) return send({ id: req.id, ok: false, error: `Unknown tool "${name}"` });
      try { const res = await fn(req.args || req.params?.args || req.params?.arguments || {}); send({ id: req.id, ok: true, ...res }); }
      catch (err) { send({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) }); }
      return;
    }
    send({ id: req.id, ok: false, error: `Unsupported method: ${String(req.method)}` });
  })();
});
