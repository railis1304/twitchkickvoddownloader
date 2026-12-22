'use strict';
/* 16:9 -> 9:16 converter. Runs 100% in the browser: the video never leaves
 * the device. Draws the video onto a 1080x1920 canvas (blurred cover
 * background + full frame on top), stamps the free-tier watermark and
 * records the canvas with MediaRecorder.
 */
(function () {
  const fileInput = document.getElementById('conv-file');
  const startBtn = document.getElementById('conv-start');
  const stopBtn = document.getElementById('conv-stop');
  const status = document.getElementById('conv-status');
  const dlWrap = document.getElementById('conv-download');
  const canvas = document.getElementById('conv-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const video = document.createElement('video');
  video.playsInline = true;
  video.controls = false;

  let recorder = null;
  let chunks = [];
  let raf = null;
  let audioCtx = null;
  let audioDest = null;
  let sourceNode = null;

  function drawFrame() {
    const W = canvas.width, H = canvas.height;
    if (video.readyState >= 2 && video.videoWidth) {
      const vw = video.videoWidth, vh = video.videoHeight;
      // Blurred cover background
      const coverScale = Math.max(W / vw, H / vh);
      const cw = vw * coverScale, ch = vh * coverScale;
      ctx.save();
      try { ctx.filter = 'blur(48px) brightness(0.65)'; } catch { /* older browsers */ }
      ctx.drawImage(video, (W - cw) / 2, (H - ch) / 2, cw, ch);
      ctx.restore();
      // Full frame, centered
      const fitScale = Math.min(W / vw, H / vh);
      const fw = vw * fitScale, fh = vh * fitScale;
      ctx.drawImage(video, (W - fw) / 2, (H - fh) / 2, fw, fh);
    } else {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, W, H);
    }
    // Free-tier watermark
    ctx.save();
    ctx.font = '600 34px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    ctx.fillText('Twitch & Kick VOD Downloader', W / 2, H - 56);
    ctx.font = '500 24px system-ui, sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.4)';
    ctx.fillText('Free version — Pro removes the watermark', W / 2, H - 20);
    ctx.restore();
  }

  function loop() {
    drawFrame();
    raf = requestAnimationFrame(loop);
  }

  fileInput.addEventListener('change', () => {
    const f = fileInput.files && fileInput.files[0];
    if (!f) return;
    if (video.src) URL.revokeObjectURL(video.src);
    video.src = URL.createObjectURL(f);
    video.muted = false;
    video.play().catch(() => {});
    cancelAnimationFrame(raf);
    loop();
    startBtn.disabled = false;
    status.textContent = 'Video loaded. Press "Convert & download" — conversion happens in real time while the video plays.';
    dlWrap.innerHTML = '';
  });

  function pickMime() {
    const candidates = ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'];
    for (const m of candidates) {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return m;
    }
    return '';
  }

  startBtn.addEventListener('click', async () => {
    if (!video.src) return;
    const mime = pickMime();
    if (!mime) { status.textContent = 'Sorry — this browser does not support in-browser recording (MediaRecorder). Try Chrome or Edge.'; return; }
    chunks = [];
    const stream = canvas.captureStream(30);
    // Try to add the video's audio track.
    try {
      if (!audioCtx) {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        sourceNode = audioCtx.createMediaElementSource(video);
        audioDest = audioCtx.createMediaStreamDestination();
        sourceNode.connect(audioDest);
        sourceNode.connect(audioCtx.destination);
      }
      if (audioCtx.state === 'suspended') await audioCtx.resume();
      audioDest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));
    } catch { /* video-only recording */ }
    recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8_000_000 });
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    recorder.onstop = () => {
      const type = mime.split(';')[0];
      const blob = new Blob(chunks, { type });
      const ext = type.includes('mp4') ? 'mp4' : 'webm';
      const url = URL.createObjectURL(blob);
      dlWrap.innerHTML = '';
      const a = document.createElement('a');
      a.className = 'btn';
      a.href = url;
      a.download = 'vertical-9x16.' + ext;
      a.textContent = `Download your 9:16 video (${(blob.size / 1e6).toFixed(1)} MB)`;
      dlWrap.appendChild(a);
      status.textContent = 'Done! Your vertical video is ready.';
      startBtn.disabled = false;
      stopBtn.disabled = true;
    };
    video.currentTime = 0;
    await video.play().catch(() => {});
    recorder.start(1000);
    startBtn.disabled = true;
    stopBtn.disabled = false;
    status.textContent = 'Converting… the video is playing and being recorded in 9:16. Keep this tab open.';
    video.onended = () => { if (recorder && recorder.state !== 'inactive') recorder.stop(); };
  });

  stopBtn.addEventListener('click', () => {
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    video.pause();
  });
})();
