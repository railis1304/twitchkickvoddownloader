'use strict';
/* Twitch access, all server-side (the browser alone is blocked by CORS).
 *
 * Clips: resolved through Twitch's public GQL endpoint, which returns
 * signed MP4 URLs per quality.
 *
 * VODs: the metadata (title/channel/date/thumbnail) comes from GQL. The
 * video itself is read from the VOD's CloudFront "DVR" tree, whose path is
 * derived from the preview thumbnail URL — the same layout Twitch's own
 * player uses (…/chunked, …/720p60, …/480p30 … each with index-dvr.m3u8
 * and ~10s .ts segments). If that tree is unavailable for a VOD, we fall
 * back to the classic usher.ttvnw.net token flow.
 */
const { fetchText, headSize } = require('./net');
const { parseMedia, parseMaster } = require('./hls');
const { spawn } = require('child_process');

const GQL_URL = 'https://gql.twitch.tv/gql';
const WEB_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko'; // Twitch web client's public id

async function gql(query) {
  const r = await fetch(GQL_URL, {
    method: 'POST',
    headers: { 'Client-Id': WEB_CLIENT_ID, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  });
  if (!r.ok) throw new Error(`Twitch GQL returned ${r.status}`);
  const j = await r.json();
  if (j.errors && j.errors.length) throw new Error('Twitch GQL error: ' + j.errors[0].message);
  return j.data;
}

/* ---------- URL parsing ---------- */
function parseTwitchUrl(raw) {
  let u;
  try { u = new URL(raw.trim()); } catch { return null; }
  const host = u.hostname.replace(/^(www\.|m\.)/, '');
  const parts = u.pathname.split('/').filter(Boolean);
  if (host === 'clips.twitch.tv' && parts[0]) return { kind: 'clip', slug: decodeURIComponent(parts[0]) };
  if (host === 'twitch.tv') {
    if (parts[0] === 'videos' && /^\d+$/.test(parts[1] || '')) return { kind: 'vod', id: parts[1] };
    if (parts[1] === 'clip' && parts[2]) return { kind: 'clip', slug: decodeURIComponent(parts[2]), channel: parts[0] };
    if (parts[0] === 'clip' && parts[1]) return { kind: 'clip', slug: decodeURIComponent(parts[1]) };
  }
  return null;
}

/* ---------- Clips ---------- */
async function resolveClip(slug) {
  const data = await gql(`query {
    clip(slug: ${JSON.stringify(slug)}) {
      title durationSeconds createdAt thumbnailURL viewCount
      broadcaster { login displayName }
      videoQualities { height width frameRate sourceURL }
      playbackAccessToken(params: { platform: "web", playerBackend: "mediaplayer", playerType: "site" }) { signature value }
    }
  }`);
  const clip = data && data.clip;
  if (!clip) throw new Error('Twitch clip not found (it may have been deleted).');
  const tok = clip.playbackAccessToken;
  const qualities = (clip.videoQualities || [])
    .slice()
    .sort((a, b) => b.height - a.height)
    .map((q) => ({
      label: `${q.height}p${Math.round(q.frameRate) >= 50 ? Math.round(q.frameRate) : ''}`.replace(/p$/, 'p'),
      width: q.width,
      height: q.height,
      frameRate: Math.round(q.frameRate),
      url: `${q.sourceURL}?sig=${tok.signature}&token=${encodeURIComponent(tok.value)}`,
    }));
  return {
    platform: 'twitch',
    kind: 'clip',
    title: clip.title,
    channel: clip.broadcaster ? clip.broadcaster.displayName : null,
    channelLogin: clip.broadcaster ? clip.broadcaster.login : null,
    thumbnail: clip.thumbnailURL,
    durationSeconds: clip.durationSeconds,
    createdAt: clip.createdAt,
    qualities,
  };
}

/* ---------- VOD metadata ---------- */
async function getVodMeta(id) {
  const data = await gql(`query {
    video(id: "${id}") {
      title lengthSeconds createdAt previewThumbnailURL(height: 288, width: 512)
      owner { login displayName }
    }
  }`);
  const v = data && data.video;
  if (!v) throw new Error('Twitch VOD not found (it may have expired or been deleted).');
  return {
    id,
    title: v.title,
    channel: v.owner ? v.owner.displayName : null,
    channelLogin: v.owner ? v.owner.login : null,
    createdAt: v.createdAt,
    lengthSeconds: v.lengthSeconds,
    thumbnail: v.previewThumbnailURL,
  };
}

/* Derive the CloudFront DVR base from the preview thumbnail URL:
 * https://static-cdn.jtvnw.net/cf_vods/<sub>/<path>//thumb/thumb0-512x288.jpg
 *   -> https://<sub>.cloudfront.net/<path>                                   */
function vodBaseFromThumb(thumb) {
  if (!thumb) return null;
  const marker = '/cf_vods/';
  const i = thumb.indexOf(marker);
  if (i < 0) return null;
  let rest = thumb.slice(i + marker.length); // <sub>/<path>//thumb/...
  rest = rest.split('//thumb')[0].split('/thumb')[0];
  const slash = rest.indexOf('/');
  if (slash < 0) return null;
  const sub = rest.slice(0, slash);
  const path = rest.slice(slash + 1);
  if (!sub || !path) return null;
  return `https://${sub}.cloudfront.net/${path}`;
}

/* ---------- VOD qualities (DVR tree) ---------- */
const FOLDERS = [
  { id: 'chunked', label: 'Source', resolution: null },
  { id: '1080p60', label: '1080p60', resolution: '1920×1080' },
  { id: '720p60', label: '720p60', resolution: '1280×720' },
  { id: '720p30', label: '720p', resolution: '1280×720' },
  { id: '480p30', label: '480p', resolution: '854×480' },
  { id: '360p30', label: '360p', resolution: '640×360' },
  { id: '160p30', label: '160p', resolution: '284×160' },
  { id: 'audio_only', label: 'Audio only', resolution: null },
];

const cache = new Map(); // id -> {expires, meta, source}
const CACHE_MS = 10 * 60 * 1000;

async function probeResolution(segUrl) {
  // Best effort: use ffprobe (when the host has ffmpeg) on one source segment.
  try {
    const buf = await require('./net').fetchBuffer(segUrl, { timeoutMs: 30000 });
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const tmp = path.join(os.tmpdir(), `cg-probe-${process.pid}.ts`);
    fs.writeFileSync(tmp, buf);
    const out = await new Promise((resolve) => {
      const p = spawn('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate', '-of', 'json', tmp]);
      let s = '';
      p.stdout.on('data', (d) => (s += d));
      p.on('error', () => resolve(null));
      p.on('close', () => { try { fs.unlinkSync(tmp); } catch {} resolve(s); });
    });
    if (!out) return null;
    const st = JSON.parse(out).streams && JSON.parse(out).streams[0];
    if (!st) return null;
    const [n, d] = (st.r_frame_rate || '0/1').split('/').map(Number);
    const fps = d ? Math.round(n / d) : null;
    return { width: st.width, height: st.height, fps };
  } catch {
    return null;
  }
}

async function sampleBytesPerSec(parsed) {
  const segs = parsed.segments;
  if (!segs.length) return null;
  const picks = [0, 0.25, 0.5, 0.75, 0.999].map((f) => Math.min(segs.length - 1, Math.floor(f * segs.length)));
  const uniq = [...new Set(picks)];
  const sizes = await Promise.all(uniq.map((i) => headSize(segs[i].url)));
  let bytes = 0, dur = 0, n = 0;
  uniq.forEach((segIdx, k) => {
    if (sizes[k]) { bytes += sizes[k]; dur += segs[segIdx].duration; n++; }
  });
  if (!n || !dur) return null;
  return bytes / dur;
}

async function getVodSource(id) {
  const hit = cache.get(id);
  if (hit && hit.expires > Date.now()) return hit;
  const meta = await getVodMeta(id);
  const base = vodBaseFromThumb(meta.thumbnail);
  let source = null;

  if (base) {
    const qualities = [];
    let segmentDurations = null;
    for (const f of FOLDERS) {
      const playlistUrl = `${base}/${f.id}/index-dvr.m3u8`;
      let parsed = null;
      try {
        const r = await fetchText(playlistUrl);
        if (r.status === 200 && r.body.includes('#EXTINF')) parsed = parseMedia(r.body, playlistUrl);
      } catch { /* folder absent */ }
      if (!parsed || !parsed.segments.length) continue;
      if (!segmentDurations) segmentDurations = parsed.segments.map((s) => s.duration);
      const bps = await sampleBytesPerSec(parsed);
      const q = {
        id: f.id,
        label: f.label,
        resolution: f.resolution,
        playlistUrl,
        segmentCount: parsed.segments.length,
        estTotalBytes: bps ? Math.round(bps * parsed.totalDuration) : null,
        bytesPerSec: bps,
        _parsed: parsed,
      };
      if (f.id === 'chunked') {
        const probe = await probeResolution(parsed.segments[0].url);
        if (probe) {
          q.label = `${probe.height}p${probe.fps && probe.fps >= 50 ? probe.fps : ''} (Source)`;
          q.resolution = `${probe.width}×${probe.height}`;
        }
      }
      qualities.push(q);
    }
    if (qualities.length) {
      source = { kind: 'dvr', meta, qualities, segmentDurations };
    }
  }

  if (!source) {
    // Fallback: usher token flow (works from IPs Twitch does not restrict).
    const data = await gql(`query {
      video(id: "${id}") {
        playbackAccessToken(params: { platform: "web", playerBackend: "mediaplayer", playerType: "site" }) { signature value }
      }
    }`);
    const tok = data && data.video && data.video.playbackAccessToken;
    if (!tok) throw new Error('Could not get a playback token for this VOD.');
    const usher = `https://usher.ttvnw.net/api/channel/hls/${id}.m3u8?sig=${tok.signature}&token=${encodeURIComponent(tok.value)}&allow_source=true&allow_audio_only=true`;
    const r = await fetchText(usher);
    if (r.status !== 200) throw new Error(`Twitch refused the VOD playlist (HTTP ${r.status}). The VOD may be subscriber-only.`);
    const variants = parseMaster(r.body, usher);
    if (!variants.length) throw new Error('No playable qualities found for this VOD.');
    const qualities = [];
    let segmentDurations = null;
    for (let i = 0; i < variants.length; i++) {
      const v = variants[i];
      const pr = await fetchText(v.url);
      if (pr.status !== 200) continue;
      const parsed = parseMedia(pr.body, v.url);
      if (!parsed.segments.length) continue;
      if (!segmentDurations) segmentDurations = parsed.segments.map((s) => s.duration);
      const res = v.resolution ? v.resolution.replace('x', '×') : null;
      const h = v.resolution ? parseInt(v.resolution.split('x')[1], 10) : null;
      qualities.push({
        id: `usher-${i}`,
        label: h ? `${h}p${v.frameRate && v.frameRate >= 50 ? Math.round(v.frameRate) : ''}` : (v.name || 'Quality'),
        resolution: res,
        playlistUrl: v.url,
        segmentCount: parsed.segments.length,
        estTotalBytes: v.bandwidth ? Math.round((v.bandwidth / 8) * parsed.totalDuration) : null,
        bytesPerSec: v.bandwidth ? v.bandwidth / 8 : null,
        _parsed: parsed,
      });
    }
    if (!qualities.length) throw new Error('No playable qualities found for this VOD.');
    source = { kind: 'usher', meta, qualities, segmentDurations };
  }

  const entry = { expires: Date.now() + CACHE_MS, ...source };
  cache.set(id, entry);
  return entry;
}

function publicQuality(q) {
  return {
    id: q.id,
    label: q.label,
    resolution: q.resolution,
    segmentCount: q.segmentCount,
    estTotalBytes: q.estTotalBytes,
  };
}

async function getVodInfo(id) {
  const src = await getVodSource(id);
  const totalDuration = src.segmentDurations.reduce((a, b) => a + b, 0);
  return {
    platform: 'twitch',
    kind: 'vod',
    id,
    title: src.meta.title,
    channel: src.meta.channel,
    createdAt: src.meta.createdAt,
    thumbnail: src.meta.thumbnail,
    segmentCount: src.segmentDurations.length,
    segmentDurations: src.segmentDurations.map((d) => Math.round(d * 1000) / 1000),
    totalDuration: Math.round(totalDuration),
    qualities: src.qualities.map(publicQuality),
  };
}

/* Segments [first..last] are 1-based, inclusive — the numbering the UI shows. */
async function getVodSegments(id, qualityId, first, last) {
  const src = await getVodSource(id);
  const q = src.qualities.find((x) => x.id === qualityId) || src.qualities[0];
  const segs = q._parsed.segments.slice(first - 1, last);
  const dur = segs.reduce((a, s) => a + s.duration, 0);
  const estBytes = q.bytesPerSec ? Math.round(q.bytesPerSec * dur) : null;
  return { segments: segs, estBytes, quality: q };
}

module.exports = { parseTwitchUrl, resolveClip, getVodMeta, getVodInfo, getVodSegments };
