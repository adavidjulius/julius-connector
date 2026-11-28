import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

interface WorkerRequest {
  id: string;
  method: 'ping' | 'list_tools' | 'call_tool' | 'shutdown' | string;
  tool?: string;
  args?: Record<string, any>;
  params?: {
    name?: string;
    tool?: string;
    args?: Record<string, any>;
    arguments?: Record<string, any>;
  };
}

interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, any>;
}

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const VOID_HTML_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

function isExplicitLoopback(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1';
}

function isBlockedPrivateOrMetadataHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isExplicitLoopback(host)) {
    return false;
  }
  if (
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host.endsWith('.internal') ||
    host.endsWith('.local') ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::0'
  ) {
    return true;
  }

  // Handle IPv4-mapped IPv6 addresses like ::ffff:169.254.169.254
  const normalized = host.startsWith('::ffff:') ? host.slice(7) : host;
  const ipv4Match = normalized.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 0) return true;
    if (a === 10) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }

  if (normalized.startsWith('fe80:') || normalized.startsWith('fc') || normalized.startsWith('fd')) {
    return true;
  }

  return false;
}

function validatePublicHttpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  if (isBlockedPrivateOrMetadataHost(parsed.hostname)) {
    throw new Error(`Blocked internal/metadata URL host: ${parsed.hostname}`);
  }
  return parsed;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)));
}

function stripScriptsAndStyles(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
}

function htmlToCleanText(html: string): string {
  const withoutNoise = stripScriptsAndStyles(html)
    .replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|blockquote|br|header|footer|main)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(withoutNoise)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface HtmlMatch {
  tag: string;
  attrs: Record<string, string>;
  innerHtml: string;
  text: string;
}

function parseAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z0-9_:-]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(rawAttrs)) !== null) {
    const key = m[1].toLowerCase();
    const val = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? '');
    attrs[key] = val;
  }
  return attrs;
}

function findBalancedInnerHtml(html: string, tag: string, startIdx: number): string {
  if (VOID_HTML_TAGS.has(tag)) return '';
  const tagRe = new RegExp(`<(\\/?)${tag}\\b[^>]*>`, 'gi');
  tagRe.lastIndex = startIdx;
  let depth = 1;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html)) !== null) {
    const isClosing = m[1] === '/';
    const selfClosing = !isClosing && m[0].endsWith('/>');
    if (isClosing) {
      depth -= 1;
      if (depth === 0) {
        return html.slice(startIdx, m.index);
      }
    } else if (!selfClosing) {
      depth += 1;
    }
  }
  return '';
}

function matchSingleSelector(html: string, selector: string, alreadyStripped = false): HtmlMatch[] {
  const cleanHtml = alreadyStripped ? html : stripScriptsAndStyles(html);
  const sel = selector.trim();
  if (!sel) return [];

  let tagPat = '[a-zA-Z][a-zA-Z0-9:-]*';
  let reqId: string | null = null;
  let reqClass: string | null = null;
  const reqAttrs: Array<{ name: string; value?: string }> = [];

  let rem = sel;
  const attrBracketRe = /\[([^\]]+)\]/g;
  let bracketMatch: RegExpExecArray | null;
  const toStrip: string[] = [];
  while ((bracketMatch = attrBracketRe.exec(rem)) !== null) {
    toStrip.push(bracketMatch[0]);
    const expr = bracketMatch[1];
    const eqIdx = expr.indexOf('=');
    if (eqIdx === -1) {
      reqAttrs.push({ name: expr.trim().toLowerCase() });
    } else {
      const name = expr.slice(0, eqIdx).trim().toLowerCase();
      const rawVal = expr.slice(eqIdx + 1).trim();
      const unquoted = rawVal.replace(/^["']|["']$/g, '');
      reqAttrs.push({ name, value: unquoted });
    }
  }
  for (const snippet of toStrip) {
    rem = rem.replace(snippet, '');
  }

  const idMatch = rem.match(/#([a-zA-Z0-9_-]+)/);
  if (idMatch) {
    reqId = idMatch[1];
    rem = rem.replace(idMatch[0], '');
  }
  const classMatch = rem.match(/\.([a-zA-Z0-9_-]+)/);
  if (classMatch) {
    reqClass = classMatch[1];
    rem = rem.replace(classMatch[0], '');
  }
  if (rem.trim() && /^[a-zA-Z][a-zA-Z0-9-]*$/.test(rem.trim())) {
    tagPat = rem.trim().toLowerCase();
  }

  const results: HtmlMatch[] = [];
  const openRe = new RegExp(`<(${tagPat})\\b([^>]*)>`, 'gi');
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(cleanHtml)) !== null) {
    const tag = m[1].toLowerCase();
    const rawAttrs = m[2] || '';
    const attrs = parseAttributes(rawAttrs);

    if (reqId && attrs.id !== reqId) continue;
    if (reqClass) {
      const classes = (attrs.class || '').split(/\s+/).filter(Boolean);
      if (!classes.includes(reqClass)) continue;
    }
    let attrsOk = true;
    for (const reqAttr of reqAttrs) {
      if (!(reqAttr.name in attrs)) {
        attrsOk = false;
        break;
      }
      if (reqAttr.value !== undefined && attrs[reqAttr.name] !== reqAttr.value) {
        attrsOk = false;
        break;
      }
    }
    if (!attrsOk) continue;

    const startIdx = m.index + m[0].length;
    const innerHtml = findBalancedInnerHtml(cleanHtml, tag, startIdx);
    results.push({
      tag,
      attrs,
      innerHtml,
      text: htmlToCleanText(innerHtml),
    });
    if (results.length >= 200) break;
  }
  return results;
}

function splitSelectorChain(selector: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inBracket = 0;
  for (const ch of selector.trim()) {
    if (ch === '[') inBracket += 1;
    else if (ch === ']' && inBracket > 0) inBracket -= 1;
    if (/\s/.test(ch) && inBracket === 0) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else if (ch !== '>' || inBracket > 0) {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function querySelectorAll(html: string, selectorSpec: string): { items: HtmlMatch[]; attrName?: string } {
  const cleanHtml = stripScriptsAndStyles(html);
  const parts = selectorSpec.split(',').map((s) => s.trim()).filter(Boolean);
  let attrName: string | undefined;
  const collected: HtmlMatch[] = [];

  for (const part of parts) {
    const atIdx = part.lastIndexOf('@');
    let sel = part;
    if (atIdx > 0 && atIdx < part.length - 1) {
      sel = part.slice(0, atIdx).trim();
      attrName = part.slice(atIdx + 1).trim().toLowerCase();
    }
    const chain = splitSelectorChain(sel);
    if (chain.length === 0) continue;
    let currentMatches = matchSingleSelector(cleanHtml, chain[0], true);
    for (let i = 1; i < chain.length; i += 1) {
      const nextMatches: HtmlMatch[] = [];
      for (const parentMatch of currentMatches) {
        nextMatches.push(...matchSingleSelector(parentMatch.innerHtml, chain[i], true));
        if (nextMatches.length >= 200) break;
      }
      currentMatches = nextMatches;
      if (currentMatches.length === 0) break;
    }
    collected.push(...currentMatches);
  }
  return { items: collected, attrName };
}

async function readBoundedText(resp: Response): Promise<string> {
  const declaredLen = Number(resp.headers.get('content-length') || 0);
  if (declaredLen > MAX_BODY_BYTES) {
    throw new Error(`Response too large (${declaredLen} bytes exceeds ${MAX_BODY_BYTES} byte limit)`);
  }
  if (!resp.body) {
    const text = await resp.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) {
      throw new Error(`Response exceeds ${MAX_BODY_BYTES} byte limit`);
    }
    return text;
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      totalBytes += value.byteLength;
      if (totalBytes > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response exceeded ${MAX_BODY_BYTES} byte limit`);
      }
      chunks.push(value);
    }
  }
  const merged = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
  return merged.toString('utf8');
}

async function fetchPage(url: string): Promise<{ finalUrl: string; status: number; contentType: string; body: string }> {
  let currentUrl = validatePublicHttpUrl(url).toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const resp = await fetch(currentUrl, {
        headers: {
          'User-Agent': 'Julius-WebScraping-Connector/1.0 (+https://github.com/adavidjulius/julius-connector)',
          Accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8',
        },
        redirect: 'manual',
        signal: controller.signal,
      });

      if (resp.status >= 300 && resp.status < 400) {
        const location = resp.headers.get('location');
        await resp.body?.cancel().catch(() => {});
        if (!location) {
          throw new Error(`HTTP ${resp.status} redirect missing Location header`);
        }
        if (hop === MAX_REDIRECTS) {
          throw new Error(`Exceeded maximum redirects (${MAX_REDIRECTS})`);
        }
        const resolved = new URL(location, currentUrl).toString();
        currentUrl = validatePublicHttpUrl(resolved).toString();
        continue;
      }

      const contentType = resp.headers.get('content-type') || '';
      const lowerCt = contentType.toLowerCase();
      const isTextLike =
        !lowerCt ||
        lowerCt.includes('text/') ||
        lowerCt.includes('html') ||
        lowerCt.includes('json') ||
        lowerCt.includes('xml') ||
        lowerCt.includes('javascript') ||
        lowerCt.includes('xhtml');
      if (!isTextLike) {
        await resp.body?.cancel().catch(() => {});
        return {
          finalUrl: resp.url || currentUrl,
          status: resp.status,
          contentType,
          body: `[Binary or non-text content-type omitted: ${contentType}]`,
        };
      }

      const body = await readBoundedText(resp);
      return {
        finalUrl: resp.url || currentUrl,
        status: resp.status,
        contentType,
        body,
      };
    }
    throw new Error('Unexpected redirect termination');
  } finally {
    clearTimeout(timer);
  }
}

function extractTitleAndLinks(html: string, baseUrl: string) {
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? htmlToCleanText(titleMatch[1]) : '';
  const links: string[] = [];
  const hrefRe = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let m: RegExpExecArray | null;
  while ((m = hrefRe.exec(html)) !== null) {
    const raw = (m[1] || m[2] || '').trim();
    if (!raw || raw.startsWith('#') || raw.startsWith('javascript:') || raw.startsWith('mailto:')) continue;
    try {
      const resolvedUrl = new URL(raw, baseUrl);
      resolvedUrl.hash = '';
      if (!ALLOWED_PROTOCOLS.has(resolvedUrl.protocol)) continue;
      const normalized = resolvedUrl.toString();
      if (!links.includes(normalized)) links.push(normalized);
      if (links.length >= 100) break;
    } catch {
      // ignore invalid relative links
    }
  }
  return { title, links };
}

function loadManifestTools(): Array<Record<string, any>> {
  const manifestUrl = new URL('../connector.json', import.meta.url);
  const raw = readFileSync(manifestUrl, 'utf8');
  const parsed = JSON.parse(raw) as {
    tools?: Array<Record<string, any>>;
    capabilities?: { tools?: Array<Record<string, any>> };
  };
  const tools = parsed.capabilities?.tools ?? parsed.tools;
  return Array.isArray(tools) ? tools : [];
}

async function handleTool(tool: string, args: Record<string, any>) {
  if (tool === 'scrape_url') {
    const url = String(args.url || '').trim();
    if (!url) throw new Error('scrape_url requires a non-empty url argument');
    const selector = typeof args.selector === 'string' ? args.selector.trim() : '';
    const maxChars = Math.min(40000, Math.max(200, Number(args.max_chars || 12000)));
    const page = await fetchPage(url);
    const { title, links } = extractTitleAndLinks(page.body, page.finalUrl);

    let text: string;
    if (selector) {
      const { items } = querySelectorAll(page.body, selector);
      text = items.map((i) => i.text).filter(Boolean).join('\n\n');
    } else {
      text = htmlToCleanText(page.body);
    }
    const truncated = text.length > maxChars ? text.slice(0, maxChars) + '\n... [truncated]' : text;
    return {
      output: `URL: ${page.finalUrl}\nStatus: ${page.status}\nTitle: ${title || '(none)'}\n\n${truncated}`,
      data: {
        url: page.finalUrl,
        status: page.status,
        contentType: page.contentType,
        title,
        text: truncated,
        links: links.slice(0, 25),
      },
    };
  }

  if (tool === 'extract_dom') {
    const url = String(args.url || '').trim();
    if (!url) throw new Error('extract_dom requires a non-empty url argument');
    const selectors = args.selectors;
    if (!selectors || typeof selectors !== 'object' || Array.isArray(selectors)) {
      throw new Error('extract_dom requires a selectors object mapping keys to CSS selectors');
    }
    const page = await fetchPage(url);
    const extracted: Record<string, string[]> = {};
    for (const [key, sel] of Object.entries(selectors)) {
      const { items, attrName } = querySelectorAll(page.body, String(sel));
      extracted[key] = items
        .map((item) => (attrName ? item.attrs[attrName] || '' : item.text))
        .filter(Boolean);
    }
    return {
      output: JSON.stringify({ url: page.finalUrl, status: page.status, extracted }, null, 2),
      data: { url: page.finalUrl, status: page.status, extracted },
    };
  }

  if (tool === 'crawl_site') {
    const rootUrl = String(args.url || '').trim();
    if (!rootUrl) throw new Error('crawl_site requires a non-empty url argument');
    const rootParsed = validatePublicHttpUrl(rootUrl);
    rootParsed.hash = '';
    const origin = rootParsed.origin;
    const maxPages = Math.min(20, Math.max(1, Number(args.max_pages || 5)));
    const maxDepth = Math.min(3, Math.max(0, Number(args.max_depth || 1)));

    const visited = new Set<string>();
    const queue: Array<{ url: string; depth: number }> = [{ url: rootParsed.toString(), depth: 0 }];
    const pages: Array<{ url: string; depth: number; status: number; title: string; excerpt: string }> = [];

    while (queue.length > 0 && pages.length < maxPages) {
      const current = queue.shift()!;
      if (visited.has(current.url)) continue;
      visited.add(current.url);

      try {
        const fetched = await fetchPage(current.url);
        const { title, links } = extractTitleAndLinks(fetched.body, fetched.finalUrl);
        const cleanText = htmlToCleanText(fetched.body);
        pages.push({
          url: fetched.finalUrl,
          depth: current.depth,
          status: fetched.status,
          title,
          excerpt: cleanText.slice(0, 600),
        });
        if (current.depth < maxDepth) {
          for (const nextUrl of links) {
            try {
              const p = new URL(nextUrl);
              p.hash = '';
              if (p.origin === origin && !visited.has(p.toString())) {
                queue.push({ url: p.toString(), depth: current.depth + 1 });
              }
            } catch {
              // ignore malformed links
            }
          }
        }
      } catch (err) {
        pages.push({
          url: current.url,
          depth: current.depth,
          status: 0,
          title: 'Error',
          excerpt: String(err),
        });
      }
    }

    return {
      output: JSON.stringify({ root: rootParsed.toString(), crawled: pages.length, pages }, null, 2),
      data: { root: rootParsed.toString(), crawled: pages.length, pages },
    };
  }

  throw new Error(`Unknown tool "${tool}"`);
}

function writeResponse(payload: Record<string, any>, onFlushed?: () => void) {
  process.stdout.write(JSON.stringify(payload) + '\n', onFlushed);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req: WorkerRequest;
  try {
    req = JSON.parse(trimmed);
  } catch (err) {
    writeResponse({ id: '', ok: false, error: `Invalid NDJSON: ${String(err)}` });
    return;
  }

  if (req.method === 'ping') {
    writeResponse({ id: req.id, ok: true, output: 'pong', data: { status: 'ok' } });
    return;
  }

  if (req.method === 'list_tools') {
    try {
      const tools = loadManifestTools();
      writeResponse({ id: req.id, ok: true, output: `${tools.length} tool(s)`, data: { tools } });
    } catch (err) {
      writeResponse({ id: req.id, ok: false, error: `Failed to load tool list: ${String(err)}` });
    }
    return;
  }

  if (req.method === 'shutdown') {
    writeResponse({ id: req.id, ok: true, output: 'bye' }, () => {
      rl.close();
      process.exit(0);
    });
    return;
  }

  if (req.method === 'call_tool') {
    const toolName = String(req.tool || req.params?.name || req.params?.tool || '');
    const toolArgs = (req.args || req.params?.args || req.params?.arguments || {}) as Record<string, any>;
    try {
      const res = await handleTool(toolName, toolArgs);
      writeResponse({ id: req.id, ok: true, ...res });
    } catch (err) {
      writeResponse({ id: req.id, ok: false, error: String(err) });
    }
    return;
  }

  writeResponse({ id: req.id, ok: false, error: `Unsupported method: ${String(req.method)}` });
});
