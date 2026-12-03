'use strict';
// Elements are cached up front: once the teleprompter moves into the floating window,
// document.getElementById can no longer find them from this page.
const els = {}; document.querySelectorAll('[id]').forEach(e => { els[e.id] = e; });
const $ = id => els[id];
const S = { cam: null, scr: null, ctx: null, analyser: null, rec: null, chunks: [], mime: '', state: 'idle', t0: 0, acc: 0, url: null, mixCtx: null };
// Source videos must live in the DOM and be playing, or browsers hand the canvas empty frames.
const srcBox = Object.assign(document.createElement('div'), {});
srcBox.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;overflow:hidden;opacity:.01;pointer-events:none';
const mkVideo = () => { const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.autoplay = true; srcBox.append(v); return v; };
const camV = mkVideo(), scrV = mkVideo();
document.body.append(srcBox);
const attach = (v, stream) => { v.srcObject = stream; if (stream) { const p = v.play(); if (p) p.catch(() => {}); } };
const canvas = $('stage'), g = canvas.getContext('2d');
const W = canvas.width, H = canvas.height;

/* ---------- messages ---------- */
function showMsg(text, info) { const m = $('msg'); m.textContent = text; m.className = 'msg' + (info ? ' info' : ''); m.hidden = false; }
function clearMsg() { $('msg').hidden = true; }
function errText(e, what) {
  const n = e && e.name;
  if (!window.isSecureContext) return `${what} needs a secure context. Open this page via https:// or http://localhost, not a plain file or IP address.`;
  if (n === 'NotAllowedError' || n === 'SecurityError') return `Permission denied for ${what}. Click the lock icon in the address bar, allow access, then try again.`;
  if (n === 'NotFoundError' || n === 'OverconstrainedError') return `No ${what} found, or the selected device is unavailable. Check it is connected and pick another device.`;
  if (n === 'NotReadableError') return `${what} is in use by another app or tab. Close it and try again.`;
  if (n === 'AbortError') return `${what} could not be started. Try again.`;
  return `${what} failed: ${(e && e.message) || e}`;
}

/* ---------- camera & mic ---------- */
async function populateDevices() {
  const list = await navigator.mediaDevices.enumerateDevices();
  const fill = (sel, kind, label, cur) => {
    const keep = sel.value; sel.replaceChildren(new Option(label, ''));
    list.filter(d => d.kind === kind).forEach((d, i) => sel.add(new Option(d.label || `${kind} ${i + 1}`, d.deviceId)));
    sel.value = [...sel.options].some(o => o.value === (cur || keep)) ? (cur || keep) : '';
  };
  const vt = S.cam && S.cam.getVideoTracks()[0], at = S.cam && S.cam.getAudioTracks()[0];
  fill($('camSel'), 'videoinput', 'Default camera', vt && vt.getSettings().deviceId);
  fill($('micSel'), 'audioinput', 'Default microphone', at && at.getSettings().deviceId);
}
async function startMedia() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return showMsg('This browser does not support camera/microphone capture (getUserMedia).');
  if (S.state !== 'idle') return;
  clearMsg(); stopMedia();
  const cam = $('camSel').value, mic = $('micSel').value;
  const c = { video: { width: { ideal: 1280 }, height: { ideal: 720 }, ...(cam && { deviceId: { exact: cam } }) },
              audio: { echoCancellation: true, noiseSuppression: true, ...(mic && { deviceId: { exact: mic } }) } };
  try { S.cam = await navigator.mediaDevices.getUserMedia(c); }
  catch (e) {
    try { S.cam = await navigator.mediaDevices.getUserMedia({ audio: c.audio }); showMsg('Camera unavailable – microphone only. ' + errText(e, 'camera'), true); }
    catch (e2) { return showMsg(errText(e2, 'camera/microphone')); }
  }
  attach(camV, S.cam);
  S.cam.getVideoTracks().forEach(t => t.addEventListener('ended', () => { if (S.state !== 'idle') { stopRecording(); showMsg('Camera disconnected – recording stopped and saved.', true); } }));
  await populateDevices(); setupMeter(); syncButtons();
}
function stopMedia() { if (S.cam) S.cam.getTracks().forEach(t => t.stop()); S.cam = null; camV.srcObject = null; S.analyser = null; syncButtons(); }
function setupMeter() {
  S.ctx = S.ctx || new AudioContext(); S.ctx.resume();
  const at = S.cam.getAudioTracks(); if (!at.length) return;
  S.analyser = S.ctx.createAnalyser(); S.analyser.fftSize = 512;
  S.ctx.createMediaStreamSource(new MediaStream(at)).connect(S.analyser);
}
const buf = new Uint8Array(512);
(function meterLoop() {
  let lvl = 0;
  if (S.analyser) { S.analyser.getByteTimeDomainData(buf); let s = 0; for (const v of buf) s += ((v - 128) / 128) ** 2; lvl = Math.min(1, Math.sqrt(s / buf.length) * 3.5); }
  $('meter').style.width = (lvl * 100) + '%'; requestAnimationFrame(meterLoop);
})();
function toggleCam() { const t = S.cam && S.cam.getVideoTracks()[0]; if (!t) return; t.enabled = !t.enabled; syncButtons(); }
function toggleMic() { const t = S.cam && S.cam.getAudioTracks()[0]; if (!t) return; t.enabled = !t.enabled; syncButtons(); }

/* ---------- screen share ---------- */
async function toggleScreen() {
  if (S.scr) { const was = S.state !== 'idle' && needsScreen(); dropScreen(); if (was) { stopRecording(); showMsg('Screen sharing stopped – recording saved.', true); } return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) return showMsg('Screen capture is not supported in this browser.');
  clearMsg();
  try { S.scr = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: $('sysAudio').checked }); }
  catch (e) { return showMsg(e.name === 'NotAllowedError' ? 'Screen sharing was cancelled or denied. Choose a screen, window or tab to share.' : errText(e, 'screen capture')); }
  attach(scrV, S.scr);
  if (!S.scr.getAudioTracks().length && $('sysAudio').checked) showMsg('No audio was shared. To include sound, pick a browser tab and tick "Share tab audio".', true);
  S.scr.getVideoTracks()[0].addEventListener('ended', () => { // "Stop sharing" in the browser UI
    const was = S.state !== 'idle' && needsScreen(); dropScreen();
    if (was) { stopRecording(); showMsg('Screen sharing ended – recording stopped and saved.', true); }
  });
  syncButtons();
}
function dropScreen() { if (S.scr) S.scr.getTracks().forEach(t => t.stop()); S.scr = null; scrV.srcObject = null; syncButtons(); }
const needsScreen = () => $('mode').value !== 'camera';
const needsCam = () => $('mode').value !== 'screen';

/* ---------- compositing (ticked by a worker so it keeps running in background tabs) ---------- */
function fit(v, x, y, w, h, cover) {
  const vw = v.videoWidth || v.width, vh = v.videoHeight || v.height;
  if (!vw || (v.tagName === 'VIDEO' && v.readyState < 2)) return false;
  const s = (cover ? Math.max : Math.min)(w / vw, h / vh), dw = vw * s, dh = vh * s;
  g.save(); g.beginPath(); g.rect(x, y, w, h); g.clip(); g.drawImage(v, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh); g.restore(); return true;
}
function placeholder(text, x, y, w, h) {
  g.fillStyle = '#14161c'; g.fillRect(x, y, w, h); g.fillStyle = '#6b7180'; g.font = '28px system-ui'; g.textAlign = 'center'; g.fillText(text, x + w / 2, y + h / 2);
}
const camOn = () => S.cam && S.cam.getVideoTracks()[0] && S.cam.getVideoTracks()[0].enabled;
function drawCam(x, y, w, h) { if (!(camOn() && fit(processCam() || camV, x, y, w, h, true))) placeholder(S.cam ? 'Camera off' : 'No camera', x, y, w, h); }
function drawScr(x, y, w, h) { g.fillStyle = '#000'; g.fillRect(x, y, w, h); if (!(S.scr && fit(scrV, x, y, w, h, false))) placeholder('No screen shared', x, y, w, h); }
const pip = { cx: 0.85, cy: 0.8 };
function camRect() {
  const circle = $('camShape').value === 'circle', w = W * $('camSize').value / 100, h = circle ? w : w * 9 / 16;
  return { x: Math.min(W - w, Math.max(0, pip.cx * W - w / 2)), y: Math.min(H - h, Math.max(0, pip.cy * H - h / 2)), w, h, r: circle ? w / 2 : 14 };
}
function draw() {
  g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
  const m = $('mode').value;
  if (m === 'camera') drawCam(0, 0, W, H);
  else if (m === 'screen') drawScr(0, 0, W, H);
  else if (m === 'side') { const cw = Math.round(W * $('camSize').value / 100 * 1.3); drawScr(0, 0, W - cw, H); drawCam(W - cw, 0, cw, H); }
  else {
    drawScr(0, 0, W, H);
    const c = camRect();
    g.save(); g.beginPath(); g.roundRect(c.x, c.y, c.w, c.h, c.r); g.clip(); drawCam(c.x, c.y, c.w, c.h); g.restore();
    g.lineWidth = 3; g.strokeStyle = 'rgba(255,255,255,.7)'; g.beginPath(); g.roundRect(c.x, c.y, c.w, c.h, c.r); g.stroke();
  }
}
try { const w = new Worker(URL.createObjectURL(new Blob(['setInterval(()=>postMessage(0),33)']))); w.onmessage = tick; }
catch { setInterval(tick, 33); }
setInterval(() => { if (document.visibilityState === 'visible') tick(); }, 33); // fallback if the worker timer is blocked (e.g. file://)

/* ---------- recording ---------- */
function pickMime() { return ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'].find(t => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || ''; }
function startRecording() {
  if (!window.MediaRecorder) return showMsg('MediaRecorder is not supported in this browser.');
  if (needsCam() && !S.cam) return showMsg('Start your camera & mic first, or switch layout to "Screen only".');
  if (needsScreen() && !S.scr) return showMsg('Share a screen, window or tab first, or switch layout to "Camera only".');
  clearMsg();
  S.ctx = S.ctx || new AudioContext(); S.ctx.resume();
  const dest = S.ctx.createMediaStreamDestination();
  [S.cam, S.scr].forEach(st => { if (st && st.getAudioTracks().length) S.ctx.createMediaStreamSource(new MediaStream(st.getAudioTracks())).connect(dest); });
  const out = new MediaStream([...canvas.captureStream(30).getVideoTracks(), ...dest.stream.getAudioTracks()]);
  S.mime = pickMime();
  try { S.rec = new MediaRecorder(out, { ...(S.mime && { mimeType: S.mime }), videoBitsPerSecond: 6e6 }); }
  catch (e) { return showMsg('Could not start the recorder: ' + e.message); }
  S.chunks = []; S.mime = S.rec.mimeType || S.mime;
  S.rec.ondataavailable = e => e.data.size && S.chunks.push(e.data);
  S.rec.onerror = e => { showMsg('Recording error: ' + (e.error && e.error.message)); stopRecording(); };
  S.rec.onstop = finalize;
  S.rec.start(1000); S.acc = 0; S.t0 = performance.now(); S.state = 'recording';
  $('resultPanel').hidden = true; syncButtons();
}
function pauseResume() {
  if (S.state === 'recording') { S.rec.pause(); S.acc += performance.now() - S.t0; S.state = 'paused'; }
  else if (S.state === 'paused') { S.rec.resume(); S.t0 = performance.now(); S.state = 'recording'; }
  syncButtons();
}
function stopRecording() {
  if (S.state === 'idle') return;
  if (S.state === 'recording') S.acc += performance.now() - S.t0;
  S.state = 'idle'; if (S.rec && S.rec.state !== 'inactive') S.rec.stop(); syncButtons();
}
function finalize() {
  const type = (S.mime || 'video/webm').split(';')[0], ext = type.includes('mp4') ? 'mp4' : 'webm';
  const blob = new Blob(S.chunks, { type }); if (S.url) URL.revokeObjectURL(S.url); S.url = URL.createObjectURL(blob);
  $('playback').src = S.url; $('btnDownload').href = S.url;
  $('btnDownload').download = `recording-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${ext}`;
  $('fileInfo').textContent = `${ext.toUpperCase()} · ${(blob.size / 1048576).toFixed(1)} MB · ${fmtTime(S.acc)}`;
  $('resultPanel').hidden = false; $('resultPanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
const fmtTime = ms => { const s = Math.floor(ms / 1000); return [s / 3600, s / 60 % 60, s % 60].map(n => String(Math.floor(n)).padStart(2, '0')).join(':'); };
setInterval(() => { const e = S.acc + (S.state === 'recording' ? performance.now() - S.t0 : 0); $('timer').textContent = fmtTime(e); }, 200);

function syncButtons() {
  const idle = S.state === 'idle', vt = S.cam && S.cam.getVideoTracks()[0], at = S.cam && S.cam.getAudioTracks()[0];
  $('btnCam').disabled = !vt; $('btnCam').textContent = vt && !vt.enabled ? 'Turn camera on' : 'Turn camera off';
  $('btnMic').disabled = !at; $('btnMic').textContent = at && !at.enabled ? 'Unmute mic' : 'Mute mic';
  $('btnScreen').textContent = S.scr ? 'Stop sharing' : 'Share screen'; $('sysAudio').disabled = !!S.scr;
  $('btnRec').disabled = !idle; $('btnStop').disabled = idle; $('btnPause').disabled = idle;
  $('btnPause').textContent = S.state === 'paused' ? 'Resume' : 'Pause';
  ['mode', 'camSel', 'micSel', 'btnMedia'].forEach(id => $(id).disabled = !idle);
  $('dot').className = 'dot' + (S.state === 'recording' ? ' rec' : S.state === 'paused' ? ' paused' : '');
  $('statusText').textContent = { idle: 'Idle', recording: 'Recording', paused: 'Paused' }[S.state];
  $('fmt').textContent = window.MediaRecorder ? 'Format: ' + (pickMime().split(';')[0] || 'browser default') : '';
}

/* ---------- teleprompter ---------- */
const P = $('prompter'), box = $('script'); let scrolling = false, last = 0, pos = 0;
function renderScript() {
  const t = $('editor').value; box.replaceChildren();
  (t.trim() ? t : 'Your script appears here.\nUpload a file or type in the editor below.').split('\n').forEach(line => {
    const p = document.createElement('p'), h = line.match(/^#{1,6}\s+(.*)/);
    if (h) { p.className = 'h'; p.textContent = h[1]; } else p.textContent = line.trim() ? line.replace(/\*\*|__/g, '') : '\u00a0';
    box.append(p);
  });
  try { localStorage.setItem('mnemosyne.script', t); } catch {}
}
function stepScroll() { // ticked by the worker timer, so it keeps scrolling while this tab is in the background
  if (!scrolling) return;
  const now = performance.now(); pos += $('speed').value * (now - last) / 1000; last = now; P.scrollTop = pos;
  if (P.scrollTop < pos - 2) setScroll(false);
}
function setScroll(on) { scrolling = on; $('btnPlay').textContent = on ? 'Pause scroll' : 'Play scroll'; if (on) { pos = P.scrollTop; last = performance.now(); } }
function tick() { draw(); stepScroll(); }
function applyStyle() {
  P.style.setProperty('--fs', $('size').value + 'px'); P.style.setProperty('--w', $('width').value + '%'); P.style.setProperty('--al', $('align').value);
  box.classList.toggle('mirror', $('mirror').checked);
  $('speedOut').textContent = $('speed').value + ' px/s'; $('sizeOut').textContent = $('size').value + ' px'; $('widthOut').textContent = $('width').value + '%';
}

/* ---------- wiring ---------- */
$('btnMedia').onclick = startMedia; $('btnCam').onclick = toggleCam; $('btnMic').onclick = toggleMic; $('btnScreen').onclick = toggleScreen;
$('btnRec').onclick = startRecording; $('btnPause').onclick = pauseResume; $('btnStop').onclick = stopRecording;
$('camSel').onchange = $('micSel').onchange = () => { if (S.cam) startMedia(); };
if (navigator.mediaDevices) navigator.mediaDevices.addEventListener('devicechange', () => S.cam && S.state === 'idle' && populateDevices());
$('btnPlay').onclick = () => setScroll(!scrolling);
$('btnTop').onclick = () => { P.scrollTop = pos = 0; };
['speed', 'size', 'width', 'align', 'mirror'].forEach(id => $(id).oninput = applyStyle);
P.addEventListener('scroll', () => { if (!scrolling) pos = P.scrollTop; });
$('editor').oninput = renderScript;
$('btnClear').onclick = () => { $('editor').value = ''; renderScript(); };
$('file').onchange = async e => { const f = e.target.files[0]; if (!f) return; $('editor').value = await f.text(); renderScript(); P.scrollTop = pos = 0; e.target.value = ''; };
const keyHandler = e => { if (e.code === 'Space' && !e.target.closest('textarea,select,input[type=text]')) { e.preventDefault(); setScroll(!scrolling); } };
document.addEventListener('keydown', keyHandler);
window.addEventListener('beforeunload', e => { if (S.state !== 'idle') { e.preventDefault(); e.returnValue = ''; } });

/* ---------- floating teleprompter (separate window: never part of the canvas that is recorded) ---------- */
let popWin = null;
async function openPop() {
  if (popWin && !popWin.closed) return popWin.focus();
  let w = null;
  try {
    w = 'documentPictureInPicture' in window ? await documentPictureInPicture.requestWindow({ width: 520, height: 640 })
      : window.open('', 'mnemosyne-prompter', 'popup,width=520,height=640');
  } catch (e) { return showMsg('Could not open the floating teleprompter: ' + e.message); }
  if (!w) return showMsg('The popup was blocked. Allow popups for this page and try again.');
  w.document.title = 'Teleprompter';
  for (const sh of document.styleSheets) {
    try { const st = w.document.createElement('style'); st.textContent = [...sh.cssRules].map(r => r.cssText).join('\n'); w.document.head.append(st); }
    catch { if (sh.href) { const l = w.document.createElement('link'); l.rel = 'stylesheet'; l.href = sh.href; w.document.head.append(l); } }
  }
  const root = w.document.createElement('div'); root.className = 'popped';
  root.append(document.querySelector('.prompter-wrap'), $('tpControls')); w.document.body.append(root);
  $('popNote').hidden = false; w.document.addEventListener('keydown', keyHandler);
  w.addEventListener('pagehide', restorePop); popWin = w;
}
function restorePop() {
  if (!popWin) return; popWin = null;
  const wrap = $('prompter').parentNode; $('popNote').after(wrap); wrap.after($('tpControls')); $('popNote').hidden = true;
}
function closePop() { if (popWin) { const w = popWin; restorePop(); w.close(); } }
$('btnPop').onclick = openPop; $('btnBack').onclick = closePop;
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && $('popAuto').checked) closePop(); });
// Chrome/Edge: lets the browser open the floating window automatically when you switch tabs while the camera is live.
try { navigator.mediaSession.setActionHandler('enterpictureinpicture', () => openPop()); } catch {}

try { $('editor').value = localStorage.getItem('mnemosyne.script') || localStorage.getItem('booth.script') || ''; } catch {}
if (!window.isSecureContext) showMsg('Camera and screen capture need https:// or http://localhost. Serve this folder with a local server (e.g. "python3 -m http.server") and open localhost.', true);

/* ---------- camera background (blur / color / image) via MediaPipe selfie segmentation ---------- */
const MP = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const MODEL = 'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite';
const bg = { mode: 'none', seg: null, loading: false, img: null, inv: false, t: 0, ready: false };
const mC = document.createElement('canvas'), pC = document.createElement('canvas'), cC = document.createElement('canvas');
const mx = mC.getContext('2d'), px = pC.getContext('2d'), cx = cC.getContext('2d');
async function loadSegmenter() {
  if (bg.seg || bg.loading) return !!bg.seg;
  bg.loading = true; $('bgHint').textContent = 'Loading background model…';
  try {
    const { FilesetResolver, ImageSegmenter } = await import(MP + '/vision_bundle.mjs');
    const files = await FilesetResolver.forVisionTasks(MP + '/wasm');
    const opts = d => ({ baseOptions: { modelAssetPath: MODEL, delegate: d }, runningMode: 'VIDEO', outputConfidenceMasks: true, outputCategoryMask: false });
    try { bg.seg = await ImageSegmenter.createFromOptions(files, opts('GPU')); }
    catch { bg.seg = await ImageSegmenter.createFromOptions(files, opts('CPU')); }
    $('bgHint').textContent = 'Background ready.'; return true;
  } catch (e) {
    showMsg('Could not load the background model. It needs an internet connection (cdn.jsdelivr.net and storage.googleapis.com must be reachable). ' + (e.message || ''));
    $('bgMode').value = bg.mode = 'none'; bgUI(); return false;
  } finally { bg.loading = false; }
}
function updateMask(now) {
  bg.seg.segmentForVideo(camV, now, r => {
    const m = r.confidenceMasks && r.confidenceMasks[0]; if (!m) return;
    const a = m.getAsFloat32Array(), mw = m.width, mh = m.height;
    // Auto-detect mask polarity: the person is normally centred, so the centre should score higher than the top edge.
    let c = 0, n = 0, e = 0, k = 0;
    for (let y = (mh * .3) | 0; y < mh * .7; y += 4) for (let x = (mw * .35) | 0; x < mw * .65; x += 4) { c += a[y * mw + x]; n++; }
    for (let y = 0; y < mh * .1; y += 2) for (let x = 0; x < mw; x += 4) { e += a[y * mw + x]; k++; }
    const diff = c / n - e / k; if (diff > .15) bg.inv = false; else if (diff < -.15) bg.inv = true;
    if (mC.width !== mw || mC.height !== mh) { mC.width = mw; mC.height = mh; }
    const id = mx.createImageData(mw, mh), d = id.data;
    for (let i = 0; i < a.length; i++) { let p = bg.inv ? 1 - a[i] : a[i]; p = Math.min(1, Math.max(0, (p - .35) / .3)); d[4 * i] = d[4 * i + 1] = d[4 * i + 2] = 255; d[4 * i + 3] = p * 255; }
    mx.putImageData(id, 0, 0); bg.ready = true;
  });
}
function processCam() {
  if (bg.mode === 'none' || !bg.seg || camV.readyState < 2 || !camV.videoWidth) return null;
  const scale = Math.min(1, 960 / camV.videoWidth), vw = Math.round(camV.videoWidth * scale), vh = Math.round(camV.videoHeight * scale);
  if (cC.width !== vw || cC.height !== vh) { cC.width = pC.width = vw; cC.height = pC.height = vh; }
  const now = performance.now();
  if (now - bg.t > 30) { bg.t = now; try { updateMask(now); } catch {} }
  if (!bg.ready) return null;
  px.globalCompositeOperation = 'source-over'; px.clearRect(0, 0, vw, vh); px.drawImage(camV, 0, 0, vw, vh);
  px.globalCompositeOperation = 'destination-in'; px.filter = 'blur(1.5px)'; px.drawImage(mC, 0, 0, vw, vh); px.filter = 'none';
  cx.clearRect(0, 0, vw, vh);
  if (bg.mode === 'blur') { cx.filter = 'blur(14px)'; cx.drawImage(camV, -24, -24, vw + 48, vh + 48); cx.filter = 'none'; }
  else if (bg.mode === 'image' && bg.img) { const s = Math.max(vw / bg.img.width, vh / bg.img.height); cx.drawImage(bg.img, (vw - bg.img.width * s) / 2, (vh - bg.img.height * s) / 2, bg.img.width * s, bg.img.height * s); }
  else { cx.fillStyle = bg.mode === 'image' ? '#14161c' : $('bgColor').value; cx.fillRect(0, 0, vw, vh); }
  cx.drawImage(pC, 0, 0); return cC;
}
function bgUI() { const m = $('bgMode').value; $('bgColor').hidden = m !== 'color'; $('bgImgBtn').hidden = m !== 'image'; }
$('bgMode').onchange = async () => {
  clearMsg(); const m = $('bgMode').value; bgUI();
  if (m !== 'none' && !(await loadSegmenter())) return;
  bg.mode = m; bg.ready = false; $('bgHint').textContent = m === 'none' ? 'Removing the background uses an AI model downloaded on first use (needs internet).' : 'Background active.';
};
$('bgFile').onchange = e => { const f = e.target.files[0]; if (!f) return; const im = new Image(); im.onload = () => { bg.img = im; }; im.src = URL.createObjectURL(f); e.target.value = ''; };

/* camera adjust: drag to move, wheel to resize (picture-in-picture) */
const toCanvas = e => { const r = canvas.getBoundingClientRect(); return { x: (e.clientX - r.left) * W / r.width, y: (e.clientY - r.top) * H / r.height }; };
const inCam = p => { const c = camRect(); return $('mode').value === 'pip' && p.x >= c.x && p.x <= c.x + c.w && p.y >= c.y && p.y <= c.y + c.h; };
let drag = null;
canvas.addEventListener('pointerdown', e => { const p = toCanvas(e); if (inCam(p)) { drag = { dx: p.x - pip.cx * W, dy: p.y - pip.cy * H }; canvas.setPointerCapture(e.pointerId); } });
canvas.addEventListener('pointermove', e => {
  const p = toCanvas(e);
  if (drag) { pip.cx = Math.min(1, Math.max(0, (p.x - drag.dx) / W)); pip.cy = Math.min(1, Math.max(0, (p.y - drag.dy) / H)); }
  canvas.style.cursor = drag ? 'grabbing' : inCam(p) ? 'grab' : 'default';
});
canvas.addEventListener('pointerup', () => { drag = null; });
canvas.addEventListener('wheel', e => { if (inCam(toCanvas(e))) { e.preventDefault(); $('camSize').value = +$('camSize').value - Math.sign(e.deltaY) * 2; camOut(); } }, { passive: false });
const camOut = () => { $('camSizeOut').textContent = $('camSize').value + '%'; };
$('camSize').oninput = camOut;
$('btnCamReset').onclick = () => { pip.cx = 0.85; pip.cy = 0.8; $('camSize').value = 26; camOut(); };
const modeUI = () => { const m = $('mode').value; $('bgPanel').hidden = m === 'screen'; $('camAdjust').hidden = m === 'camera' || m === 'screen'; $('btnCamReset').disabled = m !== 'pip'; };
$('mode').addEventListener('change', modeUI);
camOut(); modeUI();
renderScript(); applyStyle(); syncButtons();
