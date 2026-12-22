'use strict';
/* Minimal HLS (m3u8) parsing: master playlists, media playlists, byte ranges. */

function resolveUrl(base, ref) {
  try {
    return new URL(ref, base).toString();
  } catch {
    return ref;
  }
}

function parseAttrs(line) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi;
  let m;
  const body = line.slice(line.indexOf(':') + 1);
  while ((m = re.exec(body))) out[m[1]] = m[2].replace(/^"|"$/g, '');
  return out;
}

/* Returns [{url, bandwidth, resolution, frameRate, name, codecs}] */
function parseMaster(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('#EXT-X-STREAM-INF')) {
      const attrs = parseAttrs(line);
      const url = (lines[i + 1] || '').trim();
      if (!url || url.startsWith('#')) continue;
      variants.push({
        url: resolveUrl(baseUrl, url),
        bandwidth: attrs.BANDWIDTH ? parseInt(attrs.BANDWIDTH, 10) : null,
        resolution: attrs.RESOLUTION || null,
        frameRate: attrs['FRAME-RATE'] ? parseFloat(attrs['FRAME-RATE']) : null,
        name: attrs.NAME || attrs.VIDEO || null,
        codecs: attrs.CODECS || null,
      });
    }
  }
  return variants;
}

const isMaster = (text) => text.includes('#EXT-X-STREAM-INF');

/* Returns { segments: [{url, duration, byterange:{length,offset}|null}], totalDuration, targetDuration } */
function parseMedia(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const segments = [];
  let pendingDuration = null;
  let pendingRange = null;
  let lastOffset = 0;
  let targetDuration = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = parseFloat(line.split(':')[1]);
    } else if (line.startsWith('#EXTINF:')) {
      pendingDuration = parseFloat(line.slice('#EXTINF:'.length).split(',')[0]);
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const v = line.slice('#EXT-X-BYTERANGE:'.length);
      const [len, off] = v.split('@');
      pendingRange = {
        length: parseInt(len, 10),
        offset: off !== undefined ? parseInt(off, 10) : lastOffset,
      };
    } else if (line && !line.startsWith('#')) {
      const seg = { url: resolveUrl(baseUrl, line), duration: pendingDuration || targetDuration || 0, byterange: pendingRange };
      if (pendingRange) lastOffset = pendingRange.offset + pendingRange.length;
      segments.push(seg);
      pendingDuration = null;
      pendingRange = null;
    }
  }
  const totalDuration = segments.reduce((a, s) => a + s.duration, 0);
  return { segments, totalDuration, targetDuration };
}

module.exports = { parseMaster, parseMedia, isMaster, resolveUrl };
