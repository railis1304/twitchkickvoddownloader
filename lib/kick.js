'use strict';
/* Kick access, server-side.
 * Clips: GET kick.com/api/v2/clips/<id> returns the clip's HLS playlist
 * (clips.kick.com), whose media playlist is a set of byte ranges over one
 * .ts file — we fetch exactly those ranges and join them.
 * VODs: the VOD page HTML carries the master HLS URL (stream.kick.com, AWS
 * IVS); metadata comes from the channel's videos API.
 * Note: kick.com blocks some datacenter IPs — see lib/net.js (curl path).
 */
const { fetchText, kickGet, kickJson } = require('./net');
const { parseMaster, parseMedia, isMaster } = require('./hls');

function parseKickUrl(raw) {
  let u;
  try { u = new URL(raw.trim()); } catch { return null; }
  const host = u.hostname.replace(/^(www\.|m\.)/, '');
  if (host !== 'kick.com') return null;
  const parts = u.pathname.split('/').filter(Boolean);
  // /<channel>/clips/<clip_id>
  if (parts[1] === 'clips' && parts[2]) return { kind: 'clip', channel: parts[0], clipId: decodeURIComponent(parts[2]) };
  // /clips/<clip_id>
  if (parts[0] === 'clips' && parts[1]) return { kind: 'clip', clipId: decodeURIComponent(parts[1]) };
  // /<channel>/videos/<uuid>
  if (parts[1] === 'videos' && parts[2]) return { kind: 'vod', channel: parts[0], uuid: decodeURIComponent(parts[2]) };
  // /<channel>?clip=<clip_id>
  const clipParam = u.searchParams.get('clip');
  if (clipParam) return { kind: 'clip', channel: parts[0] || null, clipId: clipParam };
  return null;
}

/* ---------- Clips ---------- */
async function getClip(clipId) {
  const data = await kickJson(`https://kick.com/api/v2/clips/${encodeURIComponent(clipId)}`);
  const clip = data && data.clip;
  if (!clip) throw new Error('Kick clip not found (it may have been deleted).');
  return clip;
}

async function resolveClip(clipId) {
  const clip = await getClip(clipId);
  return {
    platform: 'kick',
    kind: 'clip',
    title: clip.title || 'Kick clip',
    channel: clip.channel ? clip.channel.slug || clip.channel.username : null,
    thumbnail: clip.thumbnail_url || null,
    durationSeconds: clip.duration || null,
    createdAt: clip.created_at || null,
    qualities: [{ label: 'Original quality', downloadPath: `/api/kick/clip-download?id=${encodeURIComponent(clipId)}` }],
  };
}

async function getClipSegments(clipId) {
  const clip = await getClip(clipId);
  if (!clip.clip_url) throw new Error('This Kick clip has no downloadable video.');
  let url = clip.clip_url;
  let r = await fetchText(url);
  if (r.status !== 200) throw new Error(`Kick clip video returned ${r.status}.`);
  if (isMaster(r.body)) {
    const variants = parseMaster(r.body, url);
    if (!variants.length) throw new Error('No playable variant in this Kick clip.');
    url = variants.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0].url;
    r = await fetchText(url);
    if (r.status !== 200) throw new Error(`Kick clip video returned ${r.status}.`);
  }
  const parsed = parseMedia(r.body, url);
  if (!parsed.segments.length) throw new Error('No segments found in this Kick clip.');
  return { clip, segments: parsed.segments };
}

/* ---------- VODs ---------- */
const cache = new Map();
const CACHE_MS = 10 * 60 * 1000;

async function getVodSource(channel, uuid) {
  const key = `${channel}/${uuid}`;
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit;

  // Metadata from the channel's video list (best effort).
  let meta = { title: null, createdAt: null, thumbnail: null, durationSeconds: null };
  try {
    const list = await kickJson(`https://kick.com/api/v2/channels/${encodeURIComponent(channel)}/videos`);
    const items = Array.isArray(list) ? list : list.data || [];
    const found = items.find((v) => v.video && v.video.uuid === uuid);
    if (found) {
      meta = {
        title: found.session_title || null,
        createdAt: found.created_at || null,
        thumbnail: found.thumbnail && found.thumbnail.src ? found.thumbnail.src : null,
        durationSeconds: found.duration ? Math.round(found.duration / 1000) : null,
      };
    }
  } catch { /* metadata is best-effort; the page scrape below is authoritative for playback */ }

  const page = await kickGet(`https://kick.com/${encodeURIComponent(channel)}/videos/${encodeURIComponent(uuid)}`);
  if (page.status !== 200) throw new Error(`Kick VOD page returned ${page.status}.`);
  const m = page.body.match(/https:\/\/[^\s"'<>\\]+\.m3u8/);
  if (!m) throw new Error('Could not find the video stream on this Kick VOD page (it may still be processing or subscriber-only).');
  const masterUrl = m[0];
  if (!meta.title) {
    const t = page.body.match(/<meta property="og:title" content="([^"]+)"/);
    if (t) meta.title = t[1];
  }

  const mr = await fetchText(masterUrl);
  if (mr.status !== 200) throw new Error(`Kick stream returned ${mr.status}.`);
  const variants = parseMaster(mr.body, masterUrl)
    .filter((v) => v.resolution) // video renditions only
    .sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
  if (!variants.length) throw new Error('No playable qualities found for this Kick VOD.');

  const qualities = [];
  let segmentDurations = null;
  for (let i = 0; i < variants.length; i++) {
    const v = variants[i];
    const pr = await fetchText(v.url);
    if (pr.status !== 200) continue;
    const parsed = parseMedia(pr.body, v.url);
    if (!parsed.segments.length) continue;
    if (!segmentDurations) segmentDurations = parsed.segments.map((s) => s.duration);
    const [w, h] = v.resolution.split('x');
    qualities.push({
      id: `q${i}`,
      label: `${h}p${v.frameRate && v.frameRate >= 50 ? Math.round(v.frameRate) : ''}`,
      resolution: `${w}×${h}`,
      playlistUrl: v.url,
      segmentCount: parsed.segments.length,
      estTotalBytes: v.bandwidth ? Math.round((v.bandwidth / 8) * parsed.totalDuration) : null,
      bytesPerSec: v.bandwidth ? v.bandwidth / 8 : null,
      _parsed: parsed,
    });
  }
  if (!qualities.length) throw new Error('No playable qualities found for this Kick VOD.');

  const entry = { expires: Date.now() + CACHE_MS, meta: { ...meta, channel, uuid }, qualities, segmentDurations };
  cache.set(key, entry);
  return entry;
}

async function getVodInfo(channel, uuid) {
  const src = await getVodSource(channel, uuid);
  const totalDuration = src.segmentDurations.reduce((a, b) => a + b, 0);
  return {
    platform: 'kick',
    kind: 'vod',
    id: uuid,
    channel: src.meta.channel,
    title: src.meta.title || 'Kick VOD',
    createdAt: src.meta.createdAt,
    thumbnail: src.meta.thumbnail,
    segmentCount: src.segmentDurations.length,
    segmentDurations: src.segmentDurations.map((d) => Math.round(d * 1000) / 1000),
    totalDuration: Math.round(totalDuration),
    qualities: src.qualities.map((q) => ({
      id: q.id, label: q.label, resolution: q.resolution,
      segmentCount: q.segmentCount, estTotalBytes: q.estTotalBytes,
    })),
  };
}

async function getVodSegments(channel, uuid, qualityId, first, last) {
  const src = await getVodSource(channel, uuid);
  const q = src.qualities.find((x) => x.id === qualityId) || src.qualities[0];
  const segs = q._parsed.segments.slice(first - 1, last);
  const dur = segs.reduce((a, s) => a + s.duration, 0);
  const estBytes = q.bytesPerSec ? Math.round(q.bytesPerSec * dur) : null;
  return { segments: segs, estBytes, quality: q };
}

module.exports = { parseKickUrl, resolveClip, getClipSegments, getVodInfo, getVodSegments };
