'use strict';
/* Delivers HLS segments as one downloadable file.
 *
 * Preferred path (ffmpeg available): segments are fetched (3 in parallel)
 * into a temp .ts file, then remuxed with ffmpeg into a STANDARD MP4
 * (stream copy, faststart, real moov atom). A standard MP4 plays with
 * audio in every player — including the Windows default player, which
 * silently drops the audio of the fragmented MP4 that a pipe remux
 * produces. The temp file is streamed to the client and deleted.
 *
 * Fallbacks: without ffmpeg, the raw TS stream is sent as-is (playable
 * in VLC and most editors). If the temp/remux path fails mid-way
 * (e.g. disk full on a very large selection), we fall back to the old
 * streaming fragmented-MP4 remux so the download still completes.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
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

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', args);
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d.toString()).slice(-2000); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error('ffmpeg failed: ' + err.slice(-300)))));
  });
}

/* Old behaviour: pipe TS through ffmpeg into a fragmented MP4 while streaming. */
async function streamSegmentsPiped(res, segments, filename) {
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
      '-bsf:a', 'aac_adtstoasc',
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
      if (!sink.write(buf)) await new Promise((r) => sink.once('drain', r));
    }
  } catch (e) {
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

async function streamSegments(res, segments, { filename }) {
  const useFfmpeg = await checkFfmpeg();
  if (!useFfmpeg) return streamSegmentsPiped(res, segments, filename);

  const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tsPath = path.join(os.tmpdir(), `clipgrab-${stamp}.ts`);
  const mp4Path = path.join(os.tmpdir(), `clipgrab-${stamp}.mp4`);
  const cleanup = () => {
    fs.promises.unlink(tsPath).catch(() => {});
    fs.promises.unlink(mp4Path).catch(() => {});
  };

  try {
    // 1) Fetch all segments into one TS file, in order.
    const out = fs.createWriteStream(tsPath);
    for await (const buf of segmentStream(segments)) {
      if (!out.write(buf)) await new Promise((r) => out.once('drain', r));
    }
    await new Promise((r, j) => { out.end(r); out.on('error', j); });

    // 2) Remux to a standard, faststart MP4 (no re-encode).
    await runFfmpeg([
      '-hide_banner', '-loglevel', 'error',
      '-i', tsPath,
      '-c', 'copy',
      '-bsf:a', 'aac_adtstoasc',
      '-movflags', '+faststart',
      '-f', 'mp4', '-y', mp4Path,
    ]);

    // 3) Send the finished file.
    const stat = await fs.promises.stat(mp4Path);
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': stat.size,
      'Cache-Control': 'no-store',
    });
    const rs = fs.createReadStream(mp4Path);
    rs.on('error', () => { try { res.end(); } catch {} });
    res.on('close', () => { rs.destroy(); cleanup(); });
    rs.on('end', cleanup);
    rs.pipe(res);
  } catch (e) {
    cleanup();
    if (!res.headersSent) return streamSegmentsPiped(res, segments, filename);
    try { res.end(); } catch {}
  }
}

module.exports = { streamSegments, checkFfmpeg, CONCURRENCY };
