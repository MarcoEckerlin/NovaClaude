// MCP server (stdio) for internet access of the external models: search via local SearXNG, fetch pages as text.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const SEARXNG = (process.env.SEARXNG_URL || 'http://127.0.0.1:8888').replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß', euro: '€', ndash: '–', mdash: '—', hellip: '…' };
const decode = (s) => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => {
  if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
  return ENTITIES[e] ?? m;
});

// Rough HTML -> readable text: drop non-content, keep headings/lists/links as Markdown-ish lines.
function htmlToText(html, base) {
  const title = decode((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || '').trim());
  let s = html.replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|iframe|template|head|nav|footer|form)\b[\s\S]*?<\/\1>/gi, '');
  const main = /<(main|article)\b[\s\S]*<\/\1>/i.exec(s);
  if (main && main[0].length > 500) s = main[0];
  s = s.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (m, n, t) => `\n\n${'#'.repeat(+n)} ${t}\n\n`)
    .replace(/<a\b[^>]*href="([^"#][^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (m, href, t) => {
      const txt = t.replace(/<[^>]+>/g, '').trim();
      if (!txt) return '';
      try { return `[${txt}](${new URL(decode(href), base).href})`; } catch { return txt; }
    })
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<(br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|tr|table|ul|ol|blockquote|pre|li)>/gi, '\n')
    .replace(/<t[dh][^>]*>/gi, ' | ')
    .replace(/<[^>]+>/g, '');
  s = decode(s).replace(/[ \t\f\v ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { title, text: s };
}

const server = new McpServer({ name: 'novaclaude-web', version: '1.0.0' });

server.registerTool('web_search', {
  description: 'Sucht im Internet (SearXNG: Google, Bing, DuckDuckGo u. a.) und liefert Titel, URL und Ausschnitt der Treffer. Für Details danach fetch_url nutzen.',
  inputSchema: {
    query: z.string().describe('Suchbegriffe'),
    max_results: z.number().int().min(1).max(20).optional().describe('Anzahl Treffer, Standard 8'),
    language: z.string().optional().describe('Sprache, z. B. de, en, all (Standard de)'),
    time_range: z.enum(['day', 'week', 'month', 'year']).optional().describe('Nur aktuelle Treffer'),
    categories: z.enum(['general', 'news', 'it', 'science']).optional().describe('Kategorie, Standard general'),
  },
}, async ({ query, max_results = 8, language = 'de', time_range, categories = 'general' }) => {
  const u = new URL(`${SEARXNG}/search`);
  u.search = new URLSearchParams({ q: query, format: 'json', language, categories, ...(time_range ? { time_range } : {}) });
  const r = await fetch(u, { signal: AbortSignal.timeout(25000) });
  if (!r.ok) return { isError: true, content: [{ type: 'text', text: `Suche fehlgeschlagen: HTTP ${r.status}` }] };
  const d = await r.json();
  const seen = new Set();
  const hits = (d.results || []).filter((x) => !seen.has(x.url) && seen.add(x.url)).slice(0, max_results);
  const lines = hits.map((x, i) => `${i + 1}. ${x.title}\n   ${x.url}${x.publishedDate ? `\n   Datum: ${String(x.publishedDate).slice(0, 10)}` : ''}\n   ${(x.content || '').replace(/\s+/g, ' ').slice(0, 300)}`);
  if (d.answers?.length) lines.unshift(`Direkte Antwort: ${d.answers.map((a) => a.answer || a).join(' | ')}`);
  if (d.infoboxes?.length) lines.unshift(`Infobox: ${d.infoboxes[0].infobox}: ${(d.infoboxes[0].content || '').slice(0, 500)}`);
  return { content: [{ type: 'text', text: lines.join('\n\n') || 'Keine Treffer.' }] };
});

server.registerTool('fetch_url', {
  description: 'Lädt eine Webseite und gibt sie als lesbaren Text zurück (oder Rohtext bei JSON/Text).',
  inputSchema: {
    url: z.string().describe('http(s)-Adresse'),
    max_chars: z.number().int().min(500).max(60000).optional().describe('Maximale Länge, Standard 12000'),
    offset: z.number().int().min(0).optional().describe('Ab diesem Zeichen weiterlesen'),
  },
}, async ({ url, max_chars = 12000, offset = 0 }) => {
  let u;
  try { u = new URL(url); if (!/^https?:$/.test(u.protocol)) throw 0; } catch { return { isError: true, content: [{ type: 'text', text: 'Ungültige URL' }] }; }
  const r = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(30000), headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5', 'accept-language': 'de,en;q=0.8' } });
  const type = r.headers.get('content-type') || '';
  if (!/text|json|xml|javascript/.test(type)) return { isError: true, content: [{ type: 'text', text: `HTTP ${r.status}, Inhaltstyp ${type} wird nicht als Text gelesen.` }] };
  const raw = await r.text();
  const { title, text } = /html/.test(type) ? htmlToText(raw, r.url) : { title: '', text: raw };
  const part = text.slice(offset, offset + max_chars);
  const rest = text.length - offset - part.length;
  const head = `URL: ${r.url}\nStatus: ${r.status}${title ? `\nTitel: ${title}` : ''}\n\n`;
  return { content: [{ type: 'text', text: head + part + (rest > 0 ? `\n\n… (${rest} weitere Zeichen, mit offset=${offset + part.length} weiterlesen)` : '') }], isError: !r.ok };
});

await server.connect(new StdioServerTransport());
