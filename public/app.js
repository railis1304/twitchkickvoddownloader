'use strict';
/* Twitch & Kick VOD Downloader — frontend logic.
 * All platform calls go through our own server (/api/...), never directly
 * to Twitch/Kick, because browsers are blocked by CORS on VOD segments.
 */
const $ = (s, r) => (r || document).querySelector(s);

function fmtBytes(n) {
  if (n == null || !isFinite(n)) return '—';
  if (n >= 1e9) return '~' + (n / 1e9).toFixed(2) + ' GB';
  if (n >= 1e6) return '~' + (n / 1e6).toFixed(1) + ' MB';
  if (n >= 1e3) return '~' + (n / 1e3).toFixed(0) + ' KB';
  return '~' + n + ' B';
}
function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

/* Client-side link sniffing (UX only — the server validates everything). */
function sniff(raw) {
  try {
    const u = new URL(raw.trim());
    const host = u.hostname.replace(/^(www\.|m\.)/, '');
    const parts = u.pathname.split('/').filter(Boolean);
    if (host === 'clips.twitch.tv') return { platform: 'twitch', kind: 'clip' };
    if (host === 'twitch.tv') {
      if (parts[0] === 'videos') return { platform: 'twitch', kind: 'vod' };
      if (parts[1] === 'clip' || parts[0] === 'clip') return { platform: 'twitch', kind: 'clip' };
    }
    if (host === 'kick.com') {
      if (parts[1] === 'videos') return { platform: 'kick', kind: 'vod' };
      if (parts[1] === 'clips' || parts[0] === 'clips' || u.searchParams.get('clip')) return { platform: 'kick', kind: 'clip' };
    }
  } catch { /* not a URL */ }
  return null;
}

async function postJson(path, body) {
  const r = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Request failed (${r.status})`);
  return j;
}

function showError(el, msg) {
  if (!el) return;
  el.textContent = msg;
  el.style.display = 'block';
}
function hideError(el) { if (el) el.style.display = 'none'; }

/* ---------------- Clip downloader module ---------------- */
function initClipTool() {
  const form = $('#clip-form');
  if (!form) return;
  const input = $('#clip-url');
  const result = $('#clip-result');
  const err = $('#clip-error');
  const spinner = $('#clip-spinner');
  const warn = $('#vod-warn');
  const warnLink = $('#vod-warn-link');

  // Platform selector (Auto-detect / Twitch / Kick) + Paste button.
  let forcedPlatform = 'auto';
  const toggle = $('#platform-toggle');
  if (toggle) {
    toggle.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.toggle-btn');
      if (!btn) return;
      forcedPlatform = btn.dataset.platform || 'auto';
      toggle.querySelectorAll('.toggle-btn').forEach((b) => b.classList.toggle('active', b === btn));
      input.placeholder = forcedPlatform === 'twitch'
        ? 'Paste a Twitch clip link…'
        : forcedPlatform === 'kick'
          ? 'Paste a Kick clip link…'
          : 'Paste a Twitch or Kick clip link…';
      input.focus();
    });
  }
  const pasteBtn = $('#clip-paste');
  if (pasteBtn) {
    pasteBtn.addEventListener('click', async () => {
      try {
        const text = await navigator.clipboard.readText();
        if (text) { input.value = text.trim(); input.focus(); return; }
      } catch (e) { /* clipboard permission denied: fall through to focus */ }
      input.focus();
    });
  }

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    hideError(err);
    result.style.display = 'none';
    if (warn) warn.style.display = 'none';
    const url = input.value.trim();
    if (!url) return;
    const guess = sniff(url);
    if (guess && forcedPlatform !== 'auto' && guess.platform !== forcedPlatform) {
      showError(err, forcedPlatform === 'twitch'
        ? 'That looks like a Kick link, but Twitch is selected above. Switch to Kick or Auto-detect.'
        : 'That looks like a Twitch link, but Kick is selected above. Switch to Twitch or Auto-detect.');
      return;
    }
    if (guess && guess.kind === 'vod') {
      // VOD pasted into the clip box: teach, don't just fail.
      if (warn) {
        warn.style.display = 'block';
        if (warnLink) warnLink.href = '/vod-trimmer?url=' + encodeURIComponent(url);
      }
      return;
    }
    spinner.style.display = 'block';
    try {
      const data = await postJson('/api/resolve-clip', { url });
      if (data.kind === 'vod') {
        if (warn) {
          warn.style.display = 'block';
          if (warnLink) warnLink.href = '/vod-trimmer?url=' + encodeURIComponent(url);
        }
        return;
      }
      renderClipResult(result, data);
    } catch (e) {
      showError(err, e.message);
    } finally {
      spinner.style.display = 'none';
    }
  });
}

function renderClipResult(result, data) {
  const meta = $('#clip-meta', result);
  const list = $('#clip-qualities', result);
  const img = $('#clip-thumb', result);
  if (img) { img.src = data.thumbnail || ''; img.alt = data.title || ''; img.style.display = data.thumbnail ? '' : 'none'; }
  meta.innerHTML = '';
  const h = document.createElement('h3'); h.textContent = data.title || 'Clip'; meta.appendChild(h);
  const ch = document.createElement('div'); ch.className = 'channel';
  ch.textContent = data.channel ? `${data.channel} · ${data.platform === 'twitch' ? 'Twitch' : 'Kick'}` : '';
  meta.appendChild(ch);
  const sub = document.createElement('div'); sub.className = 'sub';
  sub.textContent = [data.durationSeconds ? fmtTime(data.durationSeconds) : '', fmtDate(data.createdAt)].filter(Boolean).join(' · ');
  meta.appendChild(sub);
  list.innerHTML = '';
  (data.qualities || []).forEach((q) => {
    const a = document.createElement('a');
    a.className = 'btn small';
    a.textContent = 'Download ' + q.label + (q.width ? ` · ${q.width}×${q.height}` : '');
    a.href = q.url || q.downloadPath;
    if (q.url) { a.target = '_blank'; a.rel = 'noopener'; }
    list.appendChild(a);
  });
  result.style.display = 'block';
}

/* ---------------- VOD trimmer module ---------------- */
const LIMIT_BYTES = 1_200_000_000;

function initTrimmer() {
  const form = $('#vod-form');
  if (!form) return;
  const input = $('#vod-url');
  const panel = $('#trim-panel');
  const err = $('#vod-error');
  const spinner = $('#vod-spinner');
  const clipHint = $('#clip-hint');
  const clipHintLink = $('#clip-hint-link');

  let info = null;
  let cum = []; // cumulative durations

  const els = {
    thumb: $('#vod-thumb'), title: $('#vod-title'), meta: $('#vod-meta'),
    quality: $('#q-select'), first: $('#first-seg'), last: $('#last-seg'),
    firstRange: $('#first-range'), lastRange: $('#last-range'),
    startTime: $('#start-time'), endTime: $('#end-time'),
    summary: $('#sel-summary'), limit: $('#limit-box'), download: $('#download-btn'),
  };

  function currentQuality() {
    if (!info) return null;
    return info.qualities.find((q) => q.id === els.quality.value) || info.qualities[0];
  }

  function update() {
    if (!info) return;
    const n = info.segmentCount;
    let first = parseInt(els.first.value || '1', 10);
    let last = parseInt(els.last.value || String(n), 10);
    first = Math.min(Math.max(1, first || 1), n);
    last = Math.min(Math.max(1, last || n), n);
    if (first > last) { if (document.activeElement === els.first) last = first; else first = last; }
    els.first.value = first; els.last.value = last;
    els.firstRange.value = first; els.lastRange.value = last;
    const start = cum[first - 1] || 0;
    const end = cum[last] || info.totalDuration;
    els.startTime.textContent = 'Start ' + fmtTime(start);
    els.endTime.textContent = 'End ' + fmtTime(end);
    const q = currentQuality();
    const selDur = end - start;
    const est = q && q.estTotalBytes ? q.estTotalBytes * (selDur / info.totalDuration) : null;
    els.summary.textContent =
      `Segments ${first}–${last} of ${n} · ${fmtTime(selDur)} selected` +
      (est ? ` · estimated size ${fmtBytes(est)}` : '');
    const params = new URLSearchParams({
      platform: info.platform,
      id: info.id,
      quality: q ? q.id : '',
      first: String(first),
      last: String(last),
    });
    if (info.platform === 'kick') params.set('channel', info.channel || '');
    els.download.href = '/api/vod-download?' + params.toString();
    if (est && est > LIMIT_BYTES) {
      els.limit.style.display = 'block';
      els.download.classList.add('disabled');
    } else {
      els.limit.style.display = 'none';
      els.download.classList.remove('disabled');
    }
  }

  function render(data) {
    info = data;
    cum = [0];
    data.segmentDurations.forEach((d) => cum.push(cum[cum.length - 1] + d));
    if (els.thumb) { els.thumb.src = data.thumbnail || ''; els.thumb.style.display = data.thumbnail ? '' : 'none'; }
    els.title.textContent = data.title || 'VOD';
    els.meta.textContent = [
      data.channel ? data.channel : '',
      fmtDate(data.createdAt),
      `${data.segmentCount} segments · ${fmtTime(data.totalDuration)} total`,
    ].filter(Boolean).join(' · ');
    els.quality.innerHTML = '';
    data.qualities.forEach((q) => {
      const o = document.createElement('option');
      o.value = q.id;
      o.textContent = `${q.label}${q.resolution ? ' · ' + q.resolution : ''} — ${fmtBytes(q.estTotalBytes)} full VOD`;
      els.quality.appendChild(o);
    });
    const n = data.segmentCount;
    const lastLabel = document.querySelector('label[for="last-seg"]');
    if (lastLabel) lastLabel.textContent = `Last segment (max ${n})`;
    [els.firstRange, els.lastRange].forEach((r) => { r.min = '1'; r.max = String(n); });
    els.first.value = '1';
    els.last.value = String(Math.min(n, 30));
    panel.style.display = 'block';
    update();
  }

  async function load(url) {
    hideError(err);
    if (clipHint) clipHint.style.display = 'none';
    panel.style.display = 'none';
    const guess = sniff(url);
    if (guess && guess.kind === 'clip') {
      if (clipHint) {
        clipHint.style.display = 'block';
        if (clipHintLink) clipHintLink.href = (guess.platform === 'kick' ? '/kick-clip-downloader' : '/twitch-clip-downloader');
      }
      return;
    }
    spinner.style.display = 'block';
    try {
      const data = await postJson('/api/vod-info', { url });
      if (data.kind === 'clip') {
        if (clipHint) clipHint.style.display = 'block';
        return;
      }
      render(data);
    } catch (e) {
      showError(err, e.message);
    } finally {
      spinner.style.display = 'none';
    }
  }

  form.addEventListener('submit', (ev) => { ev.preventDefault(); const u = input.value.trim(); if (u) load(u); });
  ['input', 'change'].forEach((evt) => {
    els.first.addEventListener(evt, update);
    els.last.addEventListener(evt, update);
    els.firstRange.addEventListener(evt, () => { els.first.value = els.firstRange.value; update(); });
    els.lastRange.addEventListener(evt, () => { els.last.value = els.lastRange.value; update(); });
    els.quality.addEventListener(evt, update);
  });

  const fromQuery = new URLSearchParams(location.search).get('url');
  if (fromQuery) { input.value = fromQuery; load(fromQuery); }
}

document.addEventListener('DOMContentLoaded', () => {
  initClipTool();
  initTrimmer();
});
