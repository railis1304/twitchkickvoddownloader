'use strict';
/* HTTP helpers. No external dependencies.
 *
 * Kick's site (kick.com) blocks plain Node fetch from many IPs using TLS
 * fingerprinting, while curl gets through. So Kick API/page requests go
 * through curl when it is available, with fetch as a fallback. Platform CDNs
 * (CloudFront, clips.kick.com, stream.kick.com) accept plain fetch fine.
 */
const { spawn } = require('child_process');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function curlGet(url, { headers = {}, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const args = ['-sS', '-L', '--max-time', String(Math.ceil(timeoutMs / 1000)), '-A', UA];
    for (const [k, v] of Object.entries(headers)) args.push('-H', `${k}: ${v}`);
    args.push('-w', '\n__HTTP_STATUS__:%{http_code}', url);
    const p = spawn('curl', args);
    const chunks = [];
    let err = '';
    p.stdout.on('data', (d) => chunks.push(d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => {
      const buf = Buffer.concat(chunks).toString('utf8');
      const m = buf.match(/\n__HTTP_STATUS__:(\d+)$/);
      const status = m ? parseInt(m[1], 10) : 0;
      const body = m ? buf.slice(0, m.index) : buf;
      if (code !== 0 && !status) return reject(new Error('curl failed: ' + err.trim()));
      resolve({ status, body, headers: {} });
    });
  });
}

async function fetchText(url, { headers = {}, timeoutMs = 30000 } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: ctrl.signal });
    return { status: r.status, body: await r.text(), headers: r.headers };
  } finally {
    clearTimeout(t);
  }
}

async function fetchBuffer(url, { headers = {}, timeoutMs = 60000 } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: ctrl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status} fetching segment`);
    return Buffer.from(await r.arrayBuffer());
  } finally {
    clearTimeout(t);
  }
}

async function headSize(url) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 15000);
    const r = await fetch(url, { method: 'HEAD', headers: { 'User-Agent': UA }, signal: ctrl.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    const len = r.headers.get('content-length');
    return len ? parseInt(len, 10) : null;
  } catch {
    return null;
  }
}

/* GET a kick.com URL (API or page). Tries curl first (Kick blocks Node's TLS
 * fingerprint from many IPs), falls back to fetch. */
async function kickGet(url) {
  try {
    const r = await curlGet(url, { headers: { Accept: 'application/json, text/html' } });
    if (r.status === 403) throw new Error('blocked');
    return r;
  } catch {
    const r = await fetchText(url, { headers: { Accept: 'application/json, text/html' } });
    if (r.status === 403) {
      const err = new Error(
        'Kick blocked this server\u2019s IP address (403). Kick is aggressive against datacenter IPs; try again later or from a different host.'
      );
      err.code = 'KICK_BLOCKED';
      throw err;
    }
    return r;
  }
}

async function kickJson(url) {
  const r = await kickGet(url);
  if (r.status !== 200) throw new Error(`Kick API returned ${r.status} for ${url}`);
  return JSON.parse(r.body);
}

module.exports = { UA, fetchText, fetchBuffer, headSize, kickGet, kickJson };
