'use strict';
/* Twitch & Kick VOD Downloader — standalone server (no dependencies).
 * Serves the public pages and does all platform calls server-side, because
 * browsers are blocked by CORS on Twitch VOD segments.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const twitch = require('./lib/twitch');
const kick = require('./lib/kick');
const { streamSegments } = require('./lib/download');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_SELECTION_BYTES = 1_200_000_000; // ~1.2 GB safety limit for one trim

const ROUTES = {
  '/': 'index.html',
  '/twitch-clip-downloader': 'twitch-clip-downloader.html',
  '/kick-clip-downloader': 'kick-clip-downloader.html',
  '/vod-trimmer': 'vod-trimmer.html',
  '/twitch-vod-downloader': 'twitch-vod-downloader.html',
  '/kick-vod-downloader': 'kick-vod-downloader.html',
  '/twitch-clip-to-mp4': 'twitch-clip-to-mp4.html',
  '/kick-clip-to-mp4': 'kick-clip-to-mp4.html',
  '/converter': 'converter.html',
  '/pricing': 'pricing.html',
  '/faq': 'faq.html',
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 100_000) reject(new Error('Request body too large'));
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

function detectLink(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const t = twitch.parseTwitchUrl(raw);
  if (t) return { platform: 'twitch', ...t };
  const k = kick.parseKickUrl(raw);
  if (k) return { platform: 'kick', ...k };
  return null;
}

function safeName(s, fallback) {
  const out = (s || '').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').slice(0, 60);
  return out || fallback;
}

async function handleResolveClip(req, res) {
  const { url } = await readJsonBody(req);
  const link = detectLink(url);
  if (!link) throw httpError(400, 'That does not look like a Twitch or Kick link. Paste a clip or VOD link.');
  if (link.kind === 'vod') {
    // Educational VOD x Clip signal for the frontend.
    return sendJson(res, 200, { platform: link.platform, kind: 'vod', vodUrl: url });
  }
  const out = link.platform === 'twitch'
    ? await twitch.resolveClip(link.slug)
    : await kick.resolveClip(link.clipId);
  sendJson(res, 200, out);
}

async function handleVodInfo(req, res) {
  const { url } = await readJsonBody(req);
  const link = detectLink(url);
  if (!link) throw httpError(400, 'That does not look like a Twitch or Kick link. Paste a VOD link.');
  if (link.kind === 'clip') {
    return sendJson(res, 200, { platform: link.platform, kind: 'clip', clipUrl: url });
  }
  const out = link.platform === 'twitch'
    ? await twitch.getVodInfo(link.id)
    : await kick.getVodInfo(link.channel, link.uuid);
  sendJson(res, 200, out);
}

async function handleVodDownload(req, res, params) {
  const platform = params.get('platform');
  const quality = params.get('quality') || undefined;
  const first = parseInt(params.get('first') || '1', 10);
  const last = parseInt(params.get('last') || '1', 10);
  if (!Number.isFinite(first) || !Number.isFinite(last) || first < 1 || last < first) {
    throw httpError(400, 'Invalid segment range.');
  }
  let result;
  let baseName;
  if (platform === 'twitch') {
    const id = params.get('id');
    if (!/^\d+$/.test(id || '')) throw httpError(400, 'Missing Twitch VOD id.');
    result = await twitch.getVodSegments(id, quality, first, last);
    baseName = `twitch-vod-${id}`;
  } else if (platform === 'kick') {
    const channel = params.get('channel');
    const uuid = params.get('id');
    if (!channel || !uuid) throw httpError(400, 'Missing Kick VOD reference.');
    result = await kick.getVodSegments(channel, uuid, quality, first, last);
    baseName = `kick-vod-${safeName(channel, 'channel')}`;
  } else {
    throw httpError(400, 'Unknown platform.');
  }
  if (!result.segments.length) throw httpError(400, 'That segment range is empty.');
  if (result.estBytes && result.estBytes > MAX_SELECTION_BYTES) {
    throw httpError(
      413,
      `That selection is about ${formatGB(result.estBytes)} — too large for one download (limit ~1.2 GB). ` +
      'Pick a shorter range or a lower quality, so your browser and connection can actually finish it.'
    );
  }
  const filename = `${baseName}-segments-${first}-${last}.mp4`;
  await streamSegments(res, result.segments, { filename });
}

async function handleKickClipDownload(req, res, params) {
  const id = params.get('id');
  if (!id) throw httpError(400, 'Missing Kick clip id.');
  const { clip, segments } = await kick.getClipSegments(id);
  const filename = `kick-clip-${safeName(clip.title, id)}.mp4`;
  await streamSegments(res, segments, { filename });
}

function formatGB(bytes) {
  return bytes >= 1e9 ? (bytes / 1e9).toFixed(2) + ' GB' : (bytes / 1e6).toFixed(0) + ' MB';
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function serveStatic(req, res, pathname) {
  let file = ROUTES[pathname];
  if (!file) {
    const clean = pathname.replace(/\.\.+/g, '');
    const candidate = path.join(PUBLIC_DIR, clean);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) file = clean;
  }
  if (!file) {
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h1>404 — Page not found</h1><p><a href="/">Back to Twitch &amp; Kick VOD Downloader</a></p>');
    return;
  }
  const full = path.join(PUBLIC_DIR, file);
  const ext = path.extname(full).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(full).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const pathname = u.pathname.replace(/\/+$/, '') || '/';
  try {
    if (req.method === 'POST' && pathname === '/api/resolve-clip') return await handleResolveClip(req, res);
    if (req.method === 'POST' && pathname === '/api/vod-info') return await handleVodInfo(req, res);
    if (req.method === 'GET' && pathname === '/api/vod-download') return await handleVodDownload(req, res, u.searchParams);
    if (req.method === 'GET' && pathname === '/api/kick/clip-download') return await handleKickClipDownload(req, res, u.searchParams);
    if (req.method === 'GET') return serveStatic(req, res, pathname);
    res.writeHead(405); res.end('Method not allowed');
  } catch (e) {
    if (res.headersSent) { try { res.end(); } catch {} return; }
    const status = e.status || 500;
    if (status >= 500) console.error('Error:', e);
    sendJson(res, status, { error: e.message || 'Something went wrong.' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Twitch & Kick VOD Downloader listening on port ${PORT}`);
});
