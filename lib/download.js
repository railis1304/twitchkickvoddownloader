'use strict';
/* Streams a list of HLS segments to the HTTP response, fetching up to
 * CONCURRENCY segments in parallel (prefetch) while writing them in order.
 * When ffmpeg is available on the host, the TS stream is remuxed on the fly
 * to a real MP4 container (stream copy, no re-encode). Without ffmpeg the
 * raw TS stream is sent as-is (still playable by VLC/most players and
 * accepted by editors); the file keeps the .mp4 name the user asked for.
 */
const { spawn } = require('child_process');
const { fetchBuffer } = require('./net');

const CONCURRENCY = 3;

let ffmpegAvailable = null;
function checkFfmpeg() {
  if (ffmpegAvailable !== null) return Promise.resolve(ffmpegAvailable);
  return new Promise((resolve) => {
    const p = spawn('ffmpeg', ['-version']);
    p.on('error', () => { ffmpegAvailable = false; resolve(false); });
    p.on('close', (code) => { ffmpegAvailable = code === 0; resolve(ffmpegAvailable); });
  });
}

async function fetchSegment(seg) {
  const headers = {};
  if (seg.byterange) {
    headers.Range = `bytes=${seg.byterange.offset}-${seg.byterange.offset + seg.byterange.length - 1}`;
  }
  return fetchBuffer(seg.url, { headers });
}

/* Prefetching fetcher: keeps CONCURRENCY downloads in flight, yields buffers in order. */
async function* segmentStream(segments) {
  const pending = new Map();
  let nextToStart = 0;
  const startMore = (upto) => {
    while (nextToStart < segments.length && nextToStart < upto) {
      const idx = nextToStart++;
      pending.set(idx, fetchSegment(segments[idx]).catch((e) => { e.segmentIndex = idx; throw e; }));
    }
  };
  for (let i = 0; i < segments.length; i++) {
    startMore(i + CONCURRENCY);
    const buf = await pending.get(i);
    pending.delete(i);
    yield buf;
  }
}

async function streamSegments(res, segments, { filename }) {
  const useFfmpeg = await checkFfmpeg();
  res.writeHead(200, {
    'Content-Type': 'video/mp4',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'no-store',
  });

  let sink = res;
  let ff = null;
  if (useFfmpeg) {
    ff = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error',
      '-i', 'pipe:0',
      '-c', 'copy',
      '-bsf:a', 'aac_adtstoasc', // TS carries ADTS AAC; MP4 needs it converted
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4', 'pipe:1',
    ]);
    ff.stdout.pipe(res);
    ff.stdin.on('error', () => {});
    ff.on('error', () => { try { res.end(); } catch {} });
    sink = ff.stdin;
  }

  let clientGone = false;
  res.on('close', () => {
    clientGone = true;
    if (ff) { try { ff.kill('SIGKILL'); } catch {} }
  });

  try {
    for await (const buf of segmentStream(segments)) {
      if (clientGone) break;
      if (!sink.write(buf)) {
        await new Promise((r) => sink.once('drain', r));
      }
    }
  } catch (e) {
    // Mid-stream failure: nothing clean to do but close.
    if (ff) { try { ff.stdin.end(); } catch {} }
    try { res.end(); } catch {}
    return;
  }
  if (ff) {
    ff.stdin.end();
    await new Promise((r) => ff.on('close', r));
  } else {
    res.end();
  }
}

module.exports = { streamSegments, checkFfmpeg, CONCURRENCY };
