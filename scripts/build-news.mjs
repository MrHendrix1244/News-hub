// Fetches all configured feeds and writes public/news.json. No dependencies (Node 20+).
import { readFile, writeFile } from 'node:fs/promises';

const cfg = JSON.parse(await readFile(new URL('../feeds.json', import.meta.url), 'utf8'));
const MAX_PER_TOPIC = 40;
const MAX_AGE_H = 48;
const VIDEO_MAX_AGE_D = 7;
const VIDEOS_PER_TOPIC = 12;
const OG_LOOKUPS_PER_TOPIC = 25;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';

// ---------- helpers ----------
const decode = (s = '') =>
  s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const unent = (s = '') => s.replace(/&amp;/g, '&').replace(/&#38;/g, '&').replace(/&quot;/g, '"').trim();
const tag = (xml, name) => {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? m[1] : '';
};
const attr = (xml, re) => { const m = xml.match(re); return m ? unent(m[1]) : ''; };
const hostName = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const isHttp = (u) => /^https?:\/\//.test(u || '');

async function get(url, timeout = 15000) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-NZ,en;q=0.9' }, signal: AbortSignal.timeout(timeout), redirect: 'follow' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res;
}

async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

// Previous build: reuse image lookups and YouTube channel ids between runs
let prev = {};
if (cfg.siteUrl) {
  try { prev = await (await get(cfg.siteUrl.replace(/\/?$/, '/') + 'news.json', 10000)).json(); } catch {}
}
const imageCache = prev.imageCache || {};
const channelCache = prev.channelCache || {};

// ---------- news feeds ----------
const gnews = ({ query, region }) => {
  const loc = region === 'nz' ? 'hl=en-NZ&gl=NZ&ceid=NZ:en' : 'hl=en-GB&gl=GB&ceid=GB:en';
  return `https://news.google.com/rss/search?q=${encodeURIComponent(query + ' when:2d')}&${loc}`;
};
const bing = ({ query, region }) =>
  `https://www.bing.com/news/search?q=${encodeURIComponent(query)}&format=rss&setlang=en-${region === 'nz' ? 'NZ' : 'GB'}&cc=${region === 'nz' ? 'NZ' : 'GB'}`;

function findImage(b) {
  const cands = [
    attr(b, /<media:thumbnail[^>]*url="([^"]+)"/i),
    attr(b, /<media:content[^>]*url="([^"]+)"[^>]*(?:medium="image"|type="image)/i),
    attr(b, /<media:content[^>]*(?:medium="image"|type="image[^"]*")[^>]*url="([^"]+)"/i),
    attr(b, /<enclosure[^>]*type="image[^"]*"[^>]*url="([^"]+)"/i),
    attr(b, /<enclosure[^>]*url="([^"]+\.(?:jpe?g|png|webp)[^"]*)"/i),
    decode(tag(b, 'News:Image')),
    attr(b, /&lt;img[^&]*?src=&quot;([^&]+)&quot;/i),
    attr(b, /<img[^>]*src="([^"]+)"/i),
  ];
  let img = cands.find(isHttp) || '';
  if (img.includes('bing.com/th')) img = img.replace(/&pid=News$/, '') + '&w=800&h=600&c=7';
  img = img.replace(/(ichef\.bbci\.co\.uk\/(?:news|ace\/standard))\/\d+\//, '$1/640/');
  return img;
}

export function parseFeed(xml, feedUrl) {
  const channelTitle = decode(tag(xml, 'title'));
  const isGoogle = feedUrl.includes('news.google.com');
  const isBing = feedUrl.includes('bing.com');
  const blocks = xml.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi) || [];
  return blocks.map((b) => {
    let title = decode(tag(b, 'title'));
    let link = decode(tag(b, 'link'));
    if (!link) link = attr(b, /<link[^>]*href="([^"]+)"/i);
    if (isBing) { try { link = new URL(link).searchParams.get('url') || link; } catch {} }
    const date = new Date(decode(tag(b, 'pubDate') || tag(b, 'published') || tag(b, 'updated') || tag(b, 'dc:date')));
    let source = decode(tag(b, 'source') || tag(b, 'News:Source'));
    if (!isGoogle && !source) source = channelTitle.replace(/\s*[-|:].*$/, '') || hostName(feedUrl);
    if (source && title.endsWith(' - ' + source)) title = title.slice(0, -(source.length + 3));
    const summary = isGoogle ? '' : decode(tag(b, 'description') || tag(b, 'summary')).slice(0, 220);
    return { title, link, source, summary, image: isGoogle ? '' : findImage(b), ts: isNaN(date) ? 0 : date.getTime() };
  }).filter((i) => i.title && isHttp(i.link));
}

async function fetchFeed(url) {
  try { return parseFeed(await (await get(url)).text(), url); }
  catch (e) { console.warn(`feed failed: ${url} (${e.message})`); return []; }
}

const norm = (t) => t.toLowerCase().replace(/[^a-z0-9 ]/g, '').split(' ').filter(Boolean).slice(0, 8).join(' ');

function merge(lists, maxAgeMs) {
  const cutoff = Date.now() - maxAgeMs;
  const seen = new Map();
  for (const i of lists.flat().filter((i) => i.ts >= cutoff && i.ts <= Date.now() + 3600e3).sort((a, b) => b.ts - a.ts)) {
    const k = norm(i.title);
    const kept = seen.get(k);
    if (!kept) seen.set(k, { ...i });
    else {
      // Same story from another source: borrow its image / direct link
      if (!kept.image && i.image) kept.image = i.image;
      if (kept.link.includes('news.google.com') && !i.link.includes('news.google.com')) kept.link = i.link;
    }
  }
  return [...seen.values()];
}

// ---------- article preview images (og:image) ----------
async function ogImage(link) {
  if (link in imageCache) return imageCache[link];
  if (link.includes('news.google.com')) return '';
  let img = '';
  try {
    const res = await get(link, 8000);
    const html = (await res.text()).slice(0, 300000);
    img = attr(html, /<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)(?::src)?["'][^>]*content=["']([^"']+)["']/i)
       || attr(html, /<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["'](?:og:image|twitter:image)["']/i);
    if (img && !isHttp(img)) img = new URL(img, res.url).href;
  } catch {}
  imageCache[link] = isHttp(img) ? img : '';
  return imageCache[link];
}

// ---------- YouTube ----------
async function channelId(ref) {
  if (/^UC[\w-]{22}$/.test(ref)) return ref;
  if (channelCache[ref]) return channelCache[ref];
  try {
    const html = await (await get('https://www.youtube.com/' + ref.replace(/^\//, ''))).text();
    const id = attr(html, /<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/)
            || attr(html, /"externalId":"(UC[\w-]{22})"/) || attr(html, /itemprop="identifier" content="(UC[\w-]{22})"/);
    if (id) channelCache[ref] = id;
    return id;
  } catch (e) { console.warn(`youtube channel lookup failed: ${ref} (${e.message})`); return ''; }
}

async function channelVideos(ref) {
  const id = await channelId(ref);
  if (!id) return [];
  try {
    const xml = await (await get('https://www.youtube.com/feeds/videos.xml?channel_id=' + id)).text();
    const channel = decode(tag(xml, 'name')) || decode(tag(xml, 'title'));
    return (xml.match(/<entry>[\s\S]*?<\/entry>/g) || []).map((e) => {
      const vid = decode(tag(e, 'yt:videoId'));
      return {
        id: vid,
        title: decode(tag(e, 'title')),
        source: channel,
        ts: new Date(decode(tag(e, 'published'))).getTime() || 0,
        image: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
        link: `https://www.youtube.com/watch?v=${vid}`,
      };
    }).filter((v) => /^[\w-]{11}$/.test(v.id));
  } catch (e) { console.warn(`youtube feed failed: ${ref} (${e.message})`); return []; }
}

// ---------- build ----------
const urlsFor = (t) => [...(t.q || []).flatMap((q) => cfg.useBing === false ? [gnews(q)] : [gnews(q), bing(q)]), ...(t.feeds || [])];
const allUrls = [...new Set([...cfg.topics.flatMap(urlsFor), ...urlsFor(cfg.breaking)])];
const results = new Map(await Promise.all(allUrls.map(async (u) => [u, await fetchFeed(u)])));

const channelRefs = [...new Set(cfg.topics.flatMap((t) => (t.videos?.channels || [])))];
const channelResults = new Map(await pool(channelRefs, 4, async (r) => [r, await channelVideos(r)]));

const topics = cfg.topics.map((t) => {
  const items = merge(urlsFor(t).map((u) => results.get(u)), MAX_AGE_H * 3600e3).slice(0, MAX_PER_TOPIC);
  let videos = [];
  if (t.videos) {
    const re = t.videos.filter ? new RegExp(t.videos.filter, 'i') : null;
    const cutoff = Date.now() - VIDEO_MAX_AGE_D * 86400e3;
    const seen = new Set();
    videos = t.videos.channels.flatMap((c) => channelResults.get(c) || [])
      .filter((v) => v.ts >= cutoff && (!re || re.test(v.title)) && !seen.has(v.id) && seen.add(v.id))
      .sort((a, b) => b.ts - a.ts).slice(0, VIDEOS_PER_TOPIC);
  }
  return { id: t.id, name: t.name, emoji: t.emoji || '', on: t.default !== false, items, videos };
});

// Fill missing images from article pages (top stories only)
const needImg = topics.flatMap((t) => t.items.slice(0, OG_LOOKUPS_PER_TOPIC).filter((i) => !i.image));
await pool(needImg, 8, async (i) => { i.image = await ogImage(i.link); });

const breakingWord = /\b(breaking|live:|live updates|just in|urgent)\b/i;
const breaking = merge(
  [...urlsFor(cfg.breaking).map((u) => results.get(u)),
   ...topics.map((t) => t.items.filter((i) => breakingWord.test(i.title)))],
  cfg.breaking.maxAgeMinutes * 60e3,
).slice(0, 15);
const imgByTitle = new Map(topics.flatMap((t) => t.items).filter((i) => i.image).map((i) => [norm(i.title), i.image]));
for (const b of breaking) if (!b.image) b.image = imgByTitle.get(norm(b.title)) || imageCache[b.link] || '';

const ok = [...results.values()].filter((r) => r.length).length;
console.log(`feeds ok: ${ok}/${allUrls.length}; youtube ok: ${[...channelResults.values()].filter((r) => r.length).length}/${channelRefs.length}`);
if (ok === 0) { console.error('All feeds failed; keeping previous deployment'); process.exit(1); }

// Keep the image cache small: only links still in use
const live = new Set([...topics.flatMap((t) => t.items), ...breaking].map((i) => i.link));
const keptCache = Object.fromEntries(Object.entries(imageCache).filter(([k]) => live.has(k)));

await writeFile(new URL('../public/news.json', import.meta.url),
  JSON.stringify({ updated: Date.now(), breaking, topics, imageCache: keptCache, channelCache }));
const all = topics.flatMap((t) => t.items);
console.log('wrote public/news.json', topics.map((t) => `${t.id}:${t.items.length}/${t.videos.length}v`).join(' '),
  `breaking:${breaking.length}`, `images:${all.filter((i) => i.image).length}/${all.length}`);
