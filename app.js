/* The speech engine runs in a background worker so the app stays responsive. */
const worker = new Worker('worker.js', { type: 'module' });
let pending = null, onDl = null;
worker.onmessage = e => {
  const m = e.data;
  if (m.type === 'dl') { onDl && onDl(m.p); return; }
  const p = pending; pending = null;
  if (p) m.type === 'error' ? p.rej(new Error(m.message)) : p.res(m);
};
worker.onerror = e => { const p = pending; pending = null; if (p) p.rej(new Error(e.message || 'The speech engine failed to start.')); };
const call = (msg, transfer) => new Promise((res, rej) => { pending = { res, rej }; worker.postMessage(msg, transfer || []); });

const $ = id => document.getElementById(id);
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
  del(k) { try { localStorage.removeItem(k); } catch (e) {} }
};
const fmt = s => { s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : String(m).padStart(2, '0')) + ':' + String(x).padStart(2, '0'); };
const stamp = d => { const p = n => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()); };
const mobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform));

/* ---------- settings ---------- */
const S = Object.assign({ quality: 'best', gpu: true, lang: '' }, store.get('scribe-settings', {}));
const saveS = () => store.set('scribe-settings', S);
let gpuOK = false, gpuBroken = false;

function config(q = S.quality) {
  const gpu = gpuOK && S.gpu && !gpuBroken;
  if (q === 'best') {
    const id = 'onnx-community/whisper-large-v3-turbo';
    if (gpu && mobile) return { q, id, device: 'webgpu', dtype: { encoder_model: 'q4f16', decoder_model_merged: 'q4f16' }, mb: 560 };
    if (gpu) return { q, id, device: 'webgpu', dtype: { encoder_model: 'fp16', decoder_model_merged: 'q4' }, mb: 1600 };
    return { q, id, device: 'wasm', dtype: 'q8', mb: 1100 };
  }
  const id = 'onnx-community/whisper-small';
  if (gpu) return { q, id, device: { encoder_model: 'webgpu', decoder_model_merged: 'wasm' }, dtype: { encoder_model: 'fp16', decoder_model_merged: 'q8' }, mb: 330 };
  return { q, id, device: 'wasm', dtype: 'q8', mb: 250 };
}
const keyOf = c => c.id + '|' + JSON.stringify(c.dtype);
const devOf = (c, part) => typeof c.device === 'string' ? c.device : c.device[part];
function safer(c) {
  if (devOf(c, 'decoder_model_merged') === 'webgpu') return { ...c, device: { encoder_model: devOf(c, 'encoder_model'), decoder_model_merged: 'wasm' } };
  if (devOf(c, 'encoder_model') === 'webgpu') return { ...c, device: 'wasm' };
  return null;
}
const SUF = { fp32: '', fp16: '_fp16', q8: '_quantized', int8: '_int8', uint8: '_uint8', q4: '_q4', q4f16: '_q4f16', bnb4: '_bnb4' };
const onnxFiles = c => ['encoder_model', 'decoder_model_merged'].map(p => 'onnx/' + p + SUF[typeof c.dtype === 'string' ? c.dtype : c.dtype[p]] + '.onnx');
const downloaded = () => store.get('scribe-downloaded', {});
const isDownloaded = c => !!downloaded()[keyOf(c)];

/* ---------- ui helpers ---------- */
function note(el, text, err) { el.hidden = !text; el.textContent = text || ''; el.className = 'note' + (err ? ' err' : ''); }
function prog(box, pct, text) { box.hidden = false; box.querySelector('i').style.width = Math.max(0, Math.min(100, pct)) + '%'; box.querySelector('p').textContent = text; }
function setStatus() {
  const c = config(), st = $('status'), name = c.q === 'best' ? 'Best' : 'Balanced';
  if (loading) { st.textContent = 'Loading ' + name + '…'; st.className = 'chip'; }
  else if (asr && asrKey === keyOf(c)) { st.textContent = '● Ready · ' + name; st.className = 'chip'; }
  else if (isDownloaded(c)) { st.textContent = name + ' · downloaded'; st.className = 'chip'; }
  else { st.textContent = name + ' · not downloaded'; st.className = 'chip off'; }
  const need = !isDownloaded(c) && !(asr && asrKey === keyOf(c));
  $('setup').hidden = !need || loading;
  $('setupText').textContent = 'One-time download of about ' + (c.mb >= 1000 ? (c.mb / 1000).toFixed(1) + ' GB' : c.mb + ' MB') + '. Use Wi-Fi. After this, Scribe works offline.';
}

/* ---------- model ---------- */
let asr = null, asrKey = '', asrCfg = null, loading = false, files = {};
async function dispose() { if (asr) { try { await call({ type: 'dispose' }); } catch (e) {} } asr = null; asrKey = ''; asrCfg = null; }
async function loadCfg(c, box) {
  await dispose();
  loading = true; files = {}; setStatus(); keepAwake(true);
  let t0dl = Date.now();
  const flag = () => { if (c.q === 'best') store.set('scribe-loading', 'best'); };
  try {
    onDl = p => {
      if (p.status !== 'progress' || !p.file || !p.total) return;
      files[p.file] = { l: p.loaded || 0, t: p.total };
      let l = 0, t = 0; for (const k in files) { l += files[k].l; t += files[k].t; }
      const secs = (Date.now() - t0dl) / 1000, rate = l / Math.max(secs, 0.1), left = (t - l) / Math.max(rate, 1);
      const extra = !isDownloaded(c) && secs > 3 ? ' · ' + (rate / 1e6).toFixed(1) + ' MB/s · ' + (left < 60 ? 'under a minute left' : 'about ' + Math.round(left / 60) + ' min left') : '';
      prog(box, l / t * 100, (isDownloaded(c) ? 'Loading the model… ' : 'Downloading… ') + Math.round(l / 1e6) + ' of ' + Math.round(t / 1e6) + ' MB' + extra + (isDownloaded(c) ? '' : '. Keep Scribe open.'));
    };
    if (!isDownloaded(c)) {
      await call({ type: 'prefetch', id: c.id, files: onnxFiles(c) });
      const d = downloaded(); d[keyOf(c)] = true; store.set('scribe-downloaded', d);
      files = {}; t0dl = Date.now();
      prog(box, 0, 'Download complete. Loading the model…');
    }
    flag();
    await call({ type: 'load', cfg: { id: c.id, device: c.device, dtype: c.dtype } });
    asr = true;
    asrKey = keyOf(c); asrCfg = c;
    const d = downloaded(); d[keyOf(c)] = true; store.set('scribe-downloaded', d);
    try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) {}
  } finally { store.del('scribe-loading'); loading = false; setStatus(); if (!recording && !busy) keepAwake(false); }
}
async function ensureModel(box) {
  const c = config();
  if (asr && asrKey === keyOf(c)) return;
  try { await loadCfg(c, box); }
  catch (e) {
    if (typeof c.device === 'string' && c.device === 'wasm') throw e;
    console.error(e); gpuBroken = true;
    note($('note'), 'The graphics chip couldn\'t run the model, so Scribe is using the processor. It\'s slower but reliable.');
    await loadCfg(config(), box);
  }
}
$('dlModel').onclick = async () => {
  $('dlModel').disabled = true; note($('note'), '');
  try { await ensureModel($('setupProg')); $('setupProg').hidden = true; }
  catch (e) { console.error(e); note($('note'), 'Download failed: ' + e.message + '. Check the connection and try again.', true); }
  $('dlModel').disabled = false; setStatus();
};

/* ---------- recording ---------- */
let rec, chunks = [], streams = [], ac, raf, t0, tick, recording = false, wake = null;
let audioBlob = null, baseName = 'recording';
const canScreen = !mobile && navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia;
$('srcSeg').hidden = !canScreen;
async function keepAwake(on) {
  try { if (on && 'wakeLock' in navigator && !wake) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => wake = null); }
        if (!on && wake) { await wake.release(); wake = null; } } catch (e) {}
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && (recording || busy || loading)) keepAwake(true); });
$('recBtn').onclick = () => recording ? stopRec() : startRec();
async function startRec() {
  note($('note'), '');
  const both = canScreen && document.querySelector('input[name=src]:checked').value === 'both';
  try {
    const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    streams = [mic];
    ac = new (window.AudioContext || window.webkitAudioContext)();
    const dest = ac.createMediaStreamDestination();
    ac.createMediaStreamSource(mic).connect(dest);
    if (both) {
      try {
        const disp = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
        streams.push(disp);
        const at = disp.getAudioTracks();
        if (at.length) ac.createMediaStreamSource(new MediaStream(at)).connect(dest);
        else note($('note'), 'Meeting sound isn\'t being shared, so only your microphone is recording. Next time tick "Share audio".');
      } catch (e) { note($('note'), 'Screen sharing was cancelled. Recording your microphone only.'); }
    }
    const an = ac.createAnalyser(); an.fftSize = 512; ac.createMediaStreamSource(dest.stream).connect(an);
    const buf = new Uint8Array(an.fftSize);
    const draw = () => { an.getByteTimeDomainData(buf); let pk = 0; for (const v of buf) pk = Math.max(pk, Math.abs(v - 128)); $('lvl').style.width = Math.min(100, pk / 0.9) + '%'; raf = requestAnimationFrame(draw); };
    draw();
    const types = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'];
    const mt = types.find(t => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || '';
    rec = new MediaRecorder(dest.stream, mt ? { mimeType: mt } : {});
    chunks = []; rec.ondataavailable = e => e.data.size && chunks.push(e.data);
    rec.onstop = finishRec;
    rec.start(1000);
    recording = true; t0 = Date.now(); keepAwake(true);
    tick = setInterval(() => $('timer').textContent = fmt((Date.now() - t0) / 1000), 500);
    $('recBtn').classList.add('on'); $('recBtn').setAttribute('aria-label', 'Stop recording');
    $('recHint').textContent = 'Recording. Keep Scribe open and the screen on.';
    $('trBtn').disabled = true;
  } catch (e) { note($('note'), 'Couldn\'t use the microphone: ' + e.message + '. Allow microphone access and try again.', true); }
}
function stopRec() { if (rec && rec.state !== 'inactive') rec.stop(); }
function finishRec() {
  recording = false; clearInterval(tick); cancelAnimationFrame(raf); $('lvl').style.width = 0; keepAwake(false);
  streams.forEach(s => s.getTracks().forEach(t => t.stop())); try { ac.close(); } catch (e) {}
  $('recBtn').classList.remove('on'); $('recBtn').setAttribute('aria-label', 'Start recording');
  $('recHint').textContent = 'Tap to record. Keep the screen on while recording.';
  const type = (rec && rec.mimeType) || 'audio/webm';
  setAudio(new Blob(chunks, { type }), 'scribe-' + stamp(new Date()), 'New recording · ' + fmt((Date.now() - t0) / 1000), true);
}
function setAudio(blob, name, label, canSave) {
  audioBlob = blob; baseName = name;
  $('player').src = URL.createObjectURL(blob);
  $('after').hidden = false; $('loadedName').textContent = label; $('saveBtn').hidden = !canSave;
  $('trBtn').disabled = busy;
}
function saveFile(blob, name) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click(); a.remove(); }
$('saveBtn').onclick = () => saveFile(audioBlob, baseName + (/mp4/.test(audioBlob.type) ? '.m4a' : '.webm'));
$('pickBtn').onclick = () => $('file').click();
$('file').onchange = e => { const f = e.target.files[0]; if (f) setAudio(f, f.name.replace(/\.[^.]+$/, ''), f.name, false); e.target.value = ''; };
window.addEventListener('beforeunload', e => { if (recording || busy) { e.preventDefault(); e.returnValue = ''; } });

/* ---------- transcription ---------- */
const clean = t => t.replace(/(.{1,20}?)\1{3,}/gsu, '$1').replace(/\s{2,}/g, ' ').trim();
async function decode(blob) {
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC({ sampleRate: 16000 });
  try {
    const b = await ctx.decodeAudioData(await blob.arrayBuffer());
    if (b.numberOfChannels === 1) return new Float32Array(b.getChannelData(0));
    const o = new Float32Array(b.length);
    for (let c = 0; c < b.numberOfChannels; c++) { const d = b.getChannelData(c); for (let i = 0; i < d.length; i++) o[i] += d[i] / b.numberOfChannels; }
    return o;
  } finally { try { ctx.close(); } catch (e) {} }
}
let busy = false, stop = false, current = null;
$('stopTr').onclick = () => { stop = true; };
$('lang').value = S.lang;
$('lang').onchange = () => { S.lang = $('lang').value; saveS(); };

$('trBtn').onclick = async () => {
  if (!audioBlob || busy) return;
  busy = true; stop = false; keepAwake(true);
  note($('trMsg'), ''); $('trBtn').disabled = true; $('stopTr').hidden = false;
  const box = $('trProg');
  try {
    prog(box, 0, 'Getting the model ready…');
    await ensureModel(box);
    prog(box, 0, 'Preparing the audio…');
    const a = await decode(audioBlob);
    if (!a.length) throw new Error('The recording is empty.');
    const N = a.length, SR = 16000, F = SR / 10;
    current = { id: Date.now(), ts: Date.now(), name: baseName, dur: N / SR, lines: [] };
    showTranscript(current);
    const cutAt = s => {
      if (N - s <= 30 * SR) return N;
      let best = s + 30 * SR, low = Infinity;
      for (let f = s + 20 * SR; f + F <= s + 30 * SR; f += F / 2) { let e = 0; for (let j = f; j < f + F; j += 2) e += a[j] * a[j]; if (e < low) { low = e; best = f + F / 2; } }
      return best;
    };
    const start = Date.now();
    for (let s = 0; s < N; ) {
      if (stop) break;
      const end = cutAt(s), c = a.subarray(s, end);
      let sum = 0, cnt = 0; for (let j = 0; j < c.length; j += 4) { sum += c[j] * c[j]; cnt++; }
      if (c.length > SR / 2 && Math.sqrt(sum / Math.max(cnt, 1)) > 0.004) {
        const o = { task: 'transcribe', return_timestamps: true, no_repeat_ngram_size: 6, max_new_tokens: 300 };
        if (S.lang) o.language = S.lang;
        let out = null;
        try { const piece = c.slice(); out = await call({ type: 'chunk', audio: piece, opts: o }, [piece.buffer]); } catch (e) { if (!(await fallBack(box))) throw e; continue; }
        const cs = out.chunks && out.chunks.length ? out.chunks : [{ text: out.text, timestamp: [0, c.length / SR] }];
        const raw = cs.map(x => x.text || '').join(' ');
        if (raw.length > 40 && clean(raw).length < raw.length * 0.5 && await fallBack(box)) continue;
        for (const x of cs) { const t = clean(x.text || ''); if (t) addLine({ start: s / SR + ((x.timestamp && x.timestamp[0]) || 0), text: t }); }
      }
      s = end;
      const el = (Date.now() - start) / 1000, eta = el / s * (N - s);
      prog(box, s / N * 100, 'Transcribing… ' + Math.round(s / N * 100) + '%' + (s < N ? ', about ' + Math.max(1, Math.round(eta / 60)) + ' min left' : ''));
      await new Promise(r => setTimeout(r, 0));
    }
    const n = current.lines.length;
    prog(box, 100, (stop ? 'Stopped. ' : 'Done. ') + (n ? n + ' lines, saved to Recent.' : 'No speech was found.'));
    if (n) saveRecent(current);
  } catch (e) {
    console.error(e);
    box.hidden = true;
    note($('trMsg'), /fetch|network|load/i.test(e.message) && !navigator.onLine
      ? 'You\'re offline and the model isn\'t downloaded yet. Connect to Wi-Fi and try again.'
      : 'Something went wrong: ' + e.message, true);
  } finally { busy = false; keepAwake(false); $('trBtn').disabled = !audioBlob; $('stopTr').hidden = true; }
};
async function fallBack(box) {
  const c = asrCfg && safer(asrCfg);
  if (!c) return false;
  note($('trMsg'), 'The graphics chip gave bad results, so Scribe switched to safe mode for the rest. It\'s slower but reliable.');
  await loadCfg(c, box);
  return true;
}

/* ---------- transcript view ---------- */
function showTranscript(t) {
  current = t; $('out').hidden = false; $('lines').innerHTML = '';
  $('outTitle').textContent = t.name || 'Transcript';
  t.lines.forEach(l => renderLine(l));
}
function addLine(l) { current.lines.push(l); renderLine(l); }
function renderLine(l) {
  const li = document.createElement('li');
  const tb = document.createElement('button'); tb.className = 't'; tb.textContent = fmt(l.start);
  tb.onclick = () => { const p = $('player'); if (!p.src) return; p.currentTime = l.start; p.play().catch(() => {}); };
  const x = document.createElement('span'); x.className = 'x'; x.contentEditable = 'true'; x.dir = 'auto'; x.textContent = l.text;
  x.onblur = () => { l.text = x.textContent.trim(); if (!busy && current && current.lines.length) saveRecent(current); };
  li.append(tb, x); $('lines').append(li);
}
const asText = () => current ? current.lines.map(l => '[' + fmt(l.start) + '] ' + l.text).join('\n') : '';
$('copyBtn').onclick = async () => { try { await navigator.clipboard.writeText(asText()); $('copyBtn').textContent = 'Copied'; setTimeout(() => $('copyBtn').textContent = 'Copy', 1500); } catch (e) { note($('trMsg'), 'Copy was blocked. Select the text and copy it instead.', true); } };
$('shareBtn').hidden = !navigator.share;
$('shareBtn').onclick = () => navigator.share({ title: current ? current.name : 'Transcript', text: asText() }).catch(() => {});
$('dlBtn').onclick = () => saveFile(new Blob(['﻿' + asText()], { type: 'text/plain;charset=utf-8' }), (current ? current.name : 'transcript') + '-transcript.txt');

/* ---------- recent ---------- */
function saveRecent(t) {
  const list = store.get('scribe-history', []).filter(x => x.id !== t.id);
  list.unshift({ id: t.id, ts: t.ts, name: t.name, dur: t.dur, lines: t.lines });
  store.set('scribe-history', list.slice(0, 50)); renderRecent();
}
function renderRecent() {
  const list = store.get('scribe-history', []);
  $('recentCard').hidden = !list.length; $('recent').innerHTML = '';
  for (const t of list) {
    const li = document.createElement('li');
    const b = document.createElement('button'); b.className = 'open';
    const d = new Date(t.ts);
    b.textContent = d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) + ' · ' + fmt(t.dur);
    const sm = document.createElement('small'); sm.dir = 'auto'; sm.textContent = (t.lines[0] && t.lines[0].text) || ''; b.append(sm);
    b.onclick = () => { showTranscript(t); $('out').scrollIntoView({ behavior: 'smooth' }); };
    const del = document.createElement('button'); del.className = 'del'; del.setAttribute('aria-label', 'Delete'); del.textContent = '×';
    del.onclick = () => { store.set('scribe-history', store.get('scribe-history', []).filter(x => x.id !== t.id)); if (current && current.id === t.id) $('out').hidden = true; renderRecent(); };
    li.append(b, del); $('recent').append(li);
  }
}

/* ---------- settings sheet ---------- */
async function storageText() {
  try { const e = await navigator.storage.estimate(); $('storage').textContent = 'Scribe is using about ' + Math.round((e.usage || 0) / 1e6) + ' MB on this device.'; }
  catch (e) { $('storage').textContent = ''; }
}
function describe() {
  const b = config('best'), l = config('balanced');
  $('bestDesc').textContent = 'Most accurate, best with dialect. ' + (b.mb >= 1000 ? (b.mb / 1000).toFixed(1) + ' GB' : b.mb + ' MB') + ' download.';
  $('balDesc').textContent = 'Lighter and quicker, less accurate. ' + l.mb + ' MB download.';
  document.querySelectorAll('input[name=q]').forEach(r => r.checked = r.value === S.quality);
  $('gpu').checked = S.gpu; $('gpuWrap').hidden = !gpuOK;
}
$('gear').onclick = () => { describe(); storageText(); $('sheet').hidden = false; };
$('closeSheet').onclick = () => { $('sheet').hidden = true; };
$('sheet').onclick = e => { if (e.target === $('sheet')) $('sheet').hidden = true; };
document.querySelectorAll('input[name=q]').forEach(r => r.onchange = () => { S.quality = r.value; saveS(); describe(); setStatus(); });
$('gpu').onchange = () => { S.gpu = $('gpu').checked; gpuBroken = false; saveS(); describe(); setStatus(); };
$('delModels').onclick = async () => {
  if (busy || loading) return;
  await dispose();
  try { await caches.delete('transformers-cache'); } catch (e) {}
  store.del('scribe-downloaded'); setStatus(); storageText();
  $('delModels').textContent = 'Deleted'; setTimeout(() => $('delModels').textContent = 'Delete downloaded models', 1500);
};

/* ---------- start ---------- */
(async () => {
  try { if (navigator.gpu) { const ad = await navigator.gpu.requestAdapter(); gpuOK = !!(ad && ad.features.has('shader-f16')); } } catch (e) {}
  if (store.get('scribe-loading', null) === 'best') {
    store.del('scribe-loading'); S.quality = 'balanced'; saveS();
    note($('note'), 'Best seemed too heavy for this device last time, so Scribe switched to Balanced. You can change it in Settings.');
  }
  setStatus(); renderRecent();
})();
