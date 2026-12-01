'use strict';
{
const $ = id => document.getElementById(id);
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
};
const fmt = s => { s = Math.max(0, Math.floor(s || 0)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : String(m).padStart(2, '0')) + ':' + String(x).padStart(2, '0'); };
const esc = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform));
const S = Object.assign({ name: '', server: '', key: '', lang: '', theme: 'system' }, store.get('scribe-cfg', {}));
const saveS = () => store.set('scribe-cfg', S);

function toast(t) { const el = $('toast'); el.textContent = t; el.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => el.hidden = true, 2600); }
function banner(t, err) { const b = $('banner'); b.hidden = !t; b.textContent = t || ''; b.className = 'note' + (err ? ' err' : ''); }

/* ---------- theme ---------- */
function applyTheme() {
  const dark = S.theme === 'dark' || (S.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name=theme-color]').content = dark ? '#121110' : '#f6f4f0';
  document.querySelectorAll('#themeSeg button').forEach(b => b.classList.toggle('on', b.dataset.th === S.theme));
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
document.querySelectorAll('#themeSeg button').forEach(b => b.onclick = () => { S.theme = b.dataset.th; saveS(); applyTheme(); });
applyTheme();

/* ---------- storage (IndexedDB) ---------- */
let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open('scribe', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('recs', { keyPath: 'id' });
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => { const t = d.transaction('recs', mode), s = t.objectStore('recs'); const r = fn(s); t.oncomplete = () => res(r && r.result); t.onerror = () => rej(t.error); });
}
const allRecs = async () => ((await tx('readonly', s => s.getAll())) || []).sort((a, b) => b.created - a.created);
const getRec = id => tx('readonly', s => s.get(id));
const putRec = r => tx('readwrite', s => s.put(r));
const delRec = id => tx('readwrite', s => s.delete(id));
async function patch(id, ch) { const r = await getRec(id); if (!r) return null; Object.assign(r, ch); await putRec(r); return r; }

/* ---------- server ---------- */
function server() { return (S.server || '').trim().replace(/\/+$/, ''); }
function needServer() {
  if (server() && S.key) return false;
  openSettings('Add your server address and password first. You\'ll find both in the setup steps.');
  return true;
}
async function api(path, opts = {}) {
  const r = await fetch(server() + path, { ...opts, headers: { ...(opts.headers || {}), 'x-scribe-key': S.key } });
  let body = null; try { body = await r.json(); } catch (e) {}
  if (r.status === 401) throw new Error('Wrong password. Check it in Settings.');
  if (!r.ok) throw new Error(detailOf(body) || ('Server error ' + r.status));
  return body;
}
function detailOf(b) {
  const d = b && b.detail;
  if (!d) return '';
  if (typeof d === 'string') return d;
  if (Array.isArray(d)) return 'The server didn\'t accept the request: ' + d.map(x => (x && (x.msg || JSON.stringify(x))) || '').join('; ');
  try { return JSON.stringify(d); } catch (e) { return String(d); }
}
const extOf = t => /mp4|m4a|aac/.test(t) ? '.m4a' : /mpeg|mp3/.test(t) ? '.mp3' : /wav/.test(t) ? '.wav' : /ogg|opus/.test(t) ? '.ogg' : /webm/.test(t) ? '.webm' : '';
async function upload(stored, name, language, onProgress) {
  // Rebuild the file from its bytes: iPhone sometimes can't re-send files kept in the app's storage.
  const type = stored.type || 'audio/mp4';
  const blob = new Blob([await stored.arrayBuffer()], { type });
  let fname = String(name || 'audio').replace(/[\\/:*?"<>|]+/g, '').trim() || 'audio';
  if (!/\.[a-z0-9]{2,4}$/i.test(fname)) fname += extOf(type) || '.m4a';
  if (!blob.size) throw new Error('The saved audio for this recording is empty, so it can\'t be sent again.');
  return new Promise((res, rej) => {
    const x = new XMLHttpRequest();
    x.open('POST', server() + '/transcribe');
    x.setRequestHeader('x-scribe-key', S.key);
    x.upload.onprogress = e => e.lengthComputable && onProgress(e.loaded / e.total);
    x.onload = () => {
      let b = null; try { b = JSON.parse(x.responseText); } catch (e) {}
      if (x.status === 401) rej(new Error('Wrong password. Check it in Settings.'));
      else if (x.status >= 200 && x.status < 300 && b && b.job) res(b.job);
      else rej(new Error(detailOf(b) || ('Upload failed (' + x.status + ')')));
    };
    x.onerror = () => rej(new Error('Couldn\'t reach your server. Check the connection and the address in Settings.'));
    const fd = new FormData(); fd.append('file', blob, fname); fd.append('language', language || '');
    x.send(fd);
  });
}

/* ---------- creating recordings ---------- */
const progressOf = {};
async function startJob(rec) {
  rec.status = 'uploading'; rec.error = ''; rec.job = ''; await putRec(rec); refresh();
  try {
    let job;
    if (rec.source === 'youtube') job = (await api('/youtube', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: rec.url, language: rec.language }) })).job;
    else job = await upload(rec.audio, rec.fileName, rec.language, p => { progressOf[rec.id] = p; if (current && current.id === rec.id) renderState(); });
    delete progressOf[rec.id];
    await patch(rec.id, { status: 'transcribing', job, started: Date.now() });
  } catch (e) { await patch(rec.id, { status: 'failed', error: (e && e.message) || String(e) }); }
  refresh(); poll();
}
async function newFromBlob(blob, name, source) {
  if (needServer()) return;
  const rec = { id: 'r' + Date.now(), name, fileName: (blob.name || name), created: Date.now(), source, language: S.lang, audio: blob, duration: 0, segments: [], tr: {} };
  await putRec(rec); location.hash = '#r-' + rec.id; startJob(rec);
}
$('pickBtn').onclick = () => $('file').click();
$('file').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) newFromBlob(f, f.name.replace(/\.[^.]+$/, ''), 'file'); };
$('ytBtn').onclick = async () => {
  const url = $('ytUrl').value.trim();
  if (!/^https?:\/\/(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//.test(url)) { toast('Paste a YouTube link first.'); return; }
  if (needServer()) return;
  const rec = { id: 'r' + Date.now(), name: 'YouTube video', created: Date.now(), source: 'youtube', url, language: S.lang, audio: null, duration: 0, segments: [], tr: {} };
  $('ytUrl').value = '';
  await putRec(rec); location.hash = '#r-' + rec.id; startJob(rec);
};

/* ---------- polling ---------- */
let polling = false;
async function poll() {
  if (polling || !server() || !S.key) return;
  polling = true;
  try {
    for (;;) {
      const recs = (await allRecs()).filter(r => (r.status === 'transcribing' && r.job) || (r.trJob && r.trJob.job));
      if (!recs.length) break;
      for (const r of recs) {
        if (r.status === 'transcribing' && r.job) {
          try {
            const j = await api('/jobs/' + r.job);
            if (j.status === 'done') {
              const ch = { status: 'done', segments: j.result.segments, duration: j.result.duration, job: '', tr: {}, engine: j.result.engine || 'whisper', note: j.result.note || '' };
              if (r.source === 'youtube' && j.result.title) ch.name = j.result.title;
              await patch(r.id, ch); refresh();
              if (document.hidden && 'Notification' in window && Notification.permission === 'granted') new Notification('Scribe', { body: (ch.name || r.name) + ' is ready.' });
            } else if (j.status === 'failed') { await patch(r.id, { status: 'failed', error: j.error || ('The server returned no details (job ' + r.job + ').'), job: '' }); refresh(); }
          } catch (e) { /* network hiccup: try again next round */ }
        }
        if (r.trJob && r.trJob.job) {
          try {
            const j = await api('/jobs/' + r.trJob.job);
            if (j.status === 'done') { const tr = r.tr || {}; tr[r.trJob.target] = j.result; await patch(r.id, { tr, trJob: null }); refresh(); }
            else if (j.status === 'failed') { await patch(r.id, { trJob: null }); toast('Translation failed: ' + j.error); refresh(); }
          } catch (e) {}
        }
      }
      if (current) renderState();
      await new Promise(r => setTimeout(r, 4000));
    }
  } finally { polling = false; }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });

/* ---------- recording ---------- */
let rec, chunks = [], streams = [], ac, raf, t0, tick, recording = false, wake = null, recSrc = 'mic';
const canScreen = !mobile && navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia;
$('srcSeg').hidden = !canScreen;
document.querySelectorAll('#srcSeg button').forEach(b => b.onclick = () => { recSrc = b.dataset.src; document.querySelectorAll('#srcSeg button').forEach(x => x.classList.toggle('on', x === b)); });
async function keepAwake(on) {
  try { if (on && 'wakeLock' in navigator && !wake) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => wake = null); }
        if (!on && wake) { await wake.release(); wake = null; } } catch (e) {}
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && recording) keepAwake(true); });
$('recBtn').onclick = () => recording ? stopRec() : startRec();
async function startRec() {
  try {
    const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    streams = [mic];
    ac = new (window.AudioContext || window.webkitAudioContext)();
    const dest = ac.createMediaStreamDestination();
    ac.createMediaStreamSource(mic).connect(dest);
    if (canScreen && recSrc === 'both') {
      try {
        const disp = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
        streams.push(disp);
        const at = disp.getAudioTracks();
        if (at.length) ac.createMediaStreamSource(new MediaStream(at)).connect(dest);
        else toast('Meeting sound isn\'t shared, so only your mic is recording.');
      } catch (e) { toast('Screen sharing cancelled. Recording your mic only.'); }
    }
    const an = ac.createAnalyser(); an.fftSize = 512; ac.createMediaStreamSource(dest.stream).connect(an);
    const buf = new Uint8Array(an.fftSize);
    const draw = () => { an.getByteTimeDomainData(buf); let pk = 0; for (const v of buf) pk = Math.max(pk, Math.abs(v - 128)); $('lvl').style.width = Math.min(100, pk / 0.9) + '%'; raf = requestAnimationFrame(draw); };
    draw();
    const mt = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'].find(t => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || '';
    rec = new MediaRecorder(dest.stream, mt ? { mimeType: mt } : {});
    chunks = []; rec.ondataavailable = e => e.data.size && chunks.push(e.data);
    rec.onstop = finishRec; rec.start(1000);
    recording = true; t0 = Date.now(); keepAwake(true);
    tick = setInterval(() => $('timer').textContent = fmt((Date.now() - t0) / 1000), 500);
    $('recBtn').classList.add('on'); $('recHint').textContent = 'Recording. Tap again to stop and transcribe.';
  } catch (e) { toast('Couldn\'t use the microphone. Allow microphone access and try again.'); }
}
function stopRec() { if (rec && rec.state !== 'inactive') rec.stop(); }
function finishRec() {
  recording = false; clearInterval(tick); cancelAnimationFrame(raf); $('lvl').style.width = 0; keepAwake(false);
  streams.forEach(s => s.getTracks().forEach(t => t.stop())); try { ac.close(); } catch (e) {}
  $('recBtn').classList.remove('on'); $('recHint').textContent = 'Tap to record. Keep Scribe open while recording.'; $('timer').textContent = '00:00';
  const type = (rec && rec.mimeType) || 'audio/webm';
  const d = new Date(), p = n => String(n).padStart(2, '0');
  const blob = new Blob(chunks, { type });
  blob.name = 'Recording ' + d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + '.' + p(d.getMinutes()) + (/mp4/.test(type) ? '.m4a' : '.webm');
  newFromBlob(blob, blob.name.replace(/\.[^.]+$/, ''), 'record');
}
window.addEventListener('beforeunload', e => { if (recording) { e.preventDefault(); e.returnValue = ''; } });

/* ---------- home & lists ---------- */
document.querySelectorAll('#modeSeg button').forEach(b => b.onclick = () => {
  document.querySelectorAll('#modeSeg button').forEach(x => x.classList.toggle('on', x === b));
  ['upload', 'record', 'youtube'].forEach(m => $('m-' + m).hidden = m !== b.dataset.mode);
});
$('lang').value = S.lang; $('lang').onchange = () => { S.lang = $('lang').value; saveS(); };
const langName = l => l === 'arabic' ? 'Arabic' : l === 'english' ? 'English' : 'Mixed';
const statusOf = r => r.status === 'done' ? '' : r.status === 'failed' ? '<span class="badge bad">FAILED</span>' : '<span class="badge run">' + (r.status === 'uploading' ? 'UPLOADING' : 'TRANSCRIBING') + '</span>';
function card(r) {
  const d = new Date(r.created);
  const meta = d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ', ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) + (r.duration ? ' · ' + fmt(r.duration) : '') + ' · ' + langName(r.language) + (r.source === 'youtube' ? ' · YouTube' : '');
  const prev = r.status === 'done' ? (r.segments || []).slice(0, 4).map(s => s.text).join(' ') : r.status === 'failed' ? (r.error || 'Failed') : 'Working on it…';
  return '<div class="item"><h4 dir="auto">' + esc(r.name) + '</h4><div class="meta">' + esc(meta) + '</div><p class="prev" dir="auto">' + statusOf(r) + (r.status === 'done' ? '<span class="badge">PREVIEW</span>' : '') + esc(prev) + '</p><button class="open" data-id="' + esc(r.id) + '">Open full transcript ›</button></div>';
}
function bindCards(el) { el.querySelectorAll('.open').forEach(b => b.onclick = () => location.hash = '#r-' + b.dataset.id); }
let filter = 'all';
document.querySelectorAll('#chips button').forEach(b => b.onclick = () => { filter = b.dataset.f; document.querySelectorAll('#chips button').forEach(x => x.classList.toggle('on', x === b)); renderLists(); });
$('search').oninput = () => renderLists();
async function renderLists() {
  const recs = await allRecs();
  const h = new Date().getHours();
  $('greet').textContent = (h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening') + (S.name ? ', ' + S.name : '');
  $('today').textContent = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
  $('recentList').innerHTML = recs.length ? recs.slice(0, 3).map(card).join('') : '<div class="empty">Your transcriptions will appear here.</div>';
  $('viewAll').textContent = recs.length ? 'View all ' + recs.length + ' →' : '';
  bindCards($('recentList'));
  const q = $('search').value.trim().toLowerCase();
  const list = recs.filter(r => (filter === 'all' || (filter === 'transcribing' ? (r.status === 'uploading' || r.status === 'transcribing') : r.status === filter))
    && (!q || (r.name + ' ' + (r.segments || []).map(s => s.text).join(' ')).toLowerCase().includes(q)));
  $('recCount').textContent = recs.length + (recs.length === 1 ? ' recording' : ' recordings');
  $('allList').innerHTML = list.length ? list.map(card).join('') : '<div class="empty">Nothing here yet.</div>';
  bindCards($('allList'));
  $('usage').textContent = usageCache ? hm(usageCache.month.a) + ' transcribed this month' : 'Scribe';
}

/* ---------- transcript view ---------- */
let current = null, tab = 'orig', trTarget = 'en', editing = false, audioUrl = null;
async function openRec(id) {
  const r = await getRec(id);
  if (location.hash !== '#r-' + id) return;
  if (!r) { location.hash = '#recordings'; return; }
  const same = current && current.id === id;
  current = r;
  if (!same) {
    tab = 'orig'; editing = false; $('v-rec').classList.remove('editing'); $('findBar').hidden = true; $('find').value = '';
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    audioUrl = r.audio ? URL.createObjectURL(r.audio) : null;
    const a = $('audio'); a.pause(); if (audioUrl) a.src = audioUrl; else a.removeAttribute('src');
    $('player').hidden = !audioUrl; setSpeed(1);
  }
  renderRec();
}
function renderRec() {
  const r = current;
  $('rTitle').textContent = r.name;
  const d = new Date(r.created);
  $('rMeta').textContent = d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) + (r.duration ? ' · ' + fmt(r.duration) : '') + ' · ' + langName(r.language) + (r.status === 'done' && r.engine ? ' · ' + (r.engine === 'cohere' ? 'Cohere' : 'Whisper') : '');
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.t === tab));
  renderState(); renderLines();
}
function renderState() {
  const r = current; if (!r) return;
  let h = '';
  if (r.status === 'uploading') { const p = progressOf[r.id]; h = '<div class="state"><div class="spin"></div>Uploading to your server…' + (p != null ? '<div class="bar"><i style="width:' + Math.round(p * 100) + '%"></i></div>' : '') + '</div>'; }
  else if (r.status === 'transcribing') { const m = Math.floor((Date.now() - (r.started || Date.now())) / 60000); h = '<div class="state"><div class="spin"></div>Transcribing on your server' + (m >= 1 ? ' · ' + m + ' min' : '') + '<br><span class="small">The first job after a break takes about a minute longer to start. You can leave this screen.</span></div>'; }
  else if (r.status === 'failed') h = '<div class="note err">' + esc(r.error || 'Something went wrong.') + '</div><div class="row"><button class="primary" id="retryBtn">Try again</button></div>';
  else if (tab === 'tr' && r.trJob) h = '<div class="state"><div class="spin"></div>Translating…</div>';
  else if (r.note && tab === 'orig') h = '<div class="note">' + esc(r.note) + '</div>';
  $('rState').innerHTML = h;
  if ($('retryBtn')) $('retryBtn').onclick = () => retry();
  $('trBar').hidden = !(r.status === 'done' && tab === 'tr' && !r.trJob);
  document.querySelectorAll('#trSeg button').forEach(b => b.classList.toggle('on', b.dataset.l === trTarget));
  $('trGo').textContent = r.tr && r.tr[trTarget] ? 'Translate again' : 'Translate';
}
function linesFor() {
  const r = current; if (r.status !== 'done') return [];
  if (tab === 'tr') { const t = r.tr && r.tr[trTarget]; return t ? r.segments.map((s, i) => ({ start: s.start, text: t[i] || '' })) : []; }
  return r.segments;
}
function renderLines() {
  const ol = $('lines'); ol.innerHTML = '';
  const q = $('find').value.trim();
  linesFor().forEach((s, i) => {
    const li = document.createElement('li'); li.dataset.i = i;
    const b = document.createElement('button'); b.className = 't'; b.textContent = fmt(s.start);
    b.onclick = () => { const a = $('audio'); if (!audioUrl) return; a.currentTime = s.start; a.play().catch(() => {}); };
    const x = document.createElement('span'); x.className = 'x'; x.dir = 'auto';
    if (q) { const re = new RegExp('(' + q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi'); x.innerHTML = esc(s.text).replace(re, '<mark>$1</mark>'); if (!re.test(s.text)) li.classList.add('hide'); }
    else x.textContent = s.text;
    if (editing && tab === 'orig') { x.contentEditable = 'true'; x.onblur = async () => { const t = x.textContent.trim(); if (t !== current.segments[i].text) { current.segments[i].text = t; await patch(current.id, { segments: current.segments }); } }; }
    li.append(b, x); ol.append(li);
  });
  if (current.status === 'done' && tab === 'tr' && !(current.tr && current.tr[trTarget]) && !current.trJob) ol.innerHTML = '<div class="empty">Choose a language and tap Translate.</div>';
}
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => { tab = b.dataset.t; renderRec(); });
document.querySelectorAll('#trSeg button').forEach(b => b.onclick = () => { trTarget = b.dataset.l; renderState(); renderLines(); });
$('trGo').onclick = async () => {
  if (needServer()) return;
  try {
    const j = await api('/translate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ texts: current.segments.map(s => s.text), target: trTarget }) });
    current = await patch(current.id, { trJob: { job: j.job, target: trTarget } }); renderState(); renderLines(); poll();
  } catch (e) { toast(e.message); }
};
$('find').oninput = () => renderLines();
$('findClose').onclick = () => { $('findBar').hidden = true; $('find').value = ''; renderLines(); };
async function retry() {
  if (!current) return;
  if (current.source !== 'youtube' && !current.audio) { toast('The audio for this one isn\'t saved, so it can\'t be re-transcribed.'); return; }
  if (needServer()) return;
  const r = await patch(current.id, { segments: [], tr: {}, trJob: null, language: S.lang });
  current = r; renderRec(); startJob(r);
}

/* player */
const a = $('audio');
const setSpeed = v => { a.playbackRate = v; $('speed').textContent = v + '×'; };
$('speed').onclick = () => { const L = [1, 1.25, 1.5, 2, 0.75]; setSpeed(L[(L.indexOf(a.playbackRate) + 1) % L.length]); };
$('playBtn').onclick = () => a.paused ? a.play().catch(() => {}) : a.pause();
$('back10').onclick = () => a.currentTime = Math.max(0, a.currentTime - 10);
$('fwd10').onclick = () => a.currentTime = Math.min(a.duration || 0, a.currentTime + 10);
a.onplay = () => $('playIcon').setAttribute('d', 'M6 5h4v14H6zM14 5h4v14h-4z');
a.onpause = () => $('playIcon').setAttribute('d', 'M8 5v14l11-7z');
a.ontimeupdate = a.onloadedmetadata = () => {
  $('ptime').textContent = fmt(a.currentTime) + ' / ' + fmt(isFinite(a.duration) ? a.duration : (current && current.duration));
  if (!current || current.status !== 'done') return;
  const segs = current.segments; let k = -1;
  for (let i = 0; i < segs.length; i++) if (segs[i].start <= a.currentTime + 0.05) k = i; else break;
  document.querySelectorAll('#lines li').forEach(li => li.classList.toggle('now', +li.dataset.i === k && !a.paused));
};

/* ---------- actions ---------- */
function sheet(id, show) { $(id).hidden = !show; }
document.querySelectorAll('[data-close]').forEach(b => b.onclick = () => b.closest('.scrim').hidden = true);
document.querySelectorAll('.scrim').forEach(s => s.addEventListener('click', e => { if (e.target === s) s.hidden = true; }));
$('actBtn').onclick = () => sheet('actions', true);
const plain = (lines, stamps = true) => lines.map(s => (stamps ? '[' + fmt(s.start) + '] ' : '') + s.text).join('\n');
const ready = () => { if (!current || current.status !== 'done') { toast('Wait until the transcript is ready.'); return false; } return true; };
document.querySelectorAll('[data-a]').forEach(b => b.onclick = async () => {
  const act = b.dataset.a; sheet('actions', false);
  if (act === 'delete') { if (!confirmDel()) return; return; }
  if (act === 'rename') { const n = prompt('Name', current.name); if (n && n.trim()) { current = await patch(current.id, { name: n.trim() }); renderRec(); } return; }
  if (act === 'retry') return retry();
  if (!ready()) return;
  if (act === 'search') { $('findBar').hidden = false; $('find').focus(); }
  if (act === 'copy') { try { await navigator.clipboard.writeText(plain(linesFor().length ? linesFor() : current.segments)); toast('Copied'); } catch (e) { toast('Copy was blocked.'); } }
  if (act === 'edit') { tab = 'orig'; editing = !editing; $('v-rec').classList.toggle('editing', editing); renderRec(); toast(editing ? 'Tap any line to edit it. Choose Edit again when done.' : 'Editing off'); }
  if (act === 'translate') { tab = 'tr'; renderRec(); }
  if (act === 'chatgpt') chatgpt();
});
let delArmed = 0;
function confirmDel() {
  if (Date.now() - delArmed < 4000) { const id = current.id; delArmed = 0; a.pause(); delRec(id).then(() => { current = null; location.hash = '#recordings'; toast('Deleted'); }); return true; }
  delArmed = Date.now(); sheet('actions', true); toast('Tap Delete again to confirm.'); return false;
}
function chatgpt() {
  const prompt = 'Summarize this transcript. It may mix Arabic and English. Give me: a short summary, the key points, any decisions, and action items with owners and dates if mentioned. Write the summary in English.\n\nTranscript:\n' + plain(current.segments);
  const copied = navigator.clipboard ? navigator.clipboard.writeText(prompt) : Promise.reject();
  const url = prompt.length < 6000 ? 'https://chatgpt.com/?q=' + encodeURIComponent(prompt) : 'https://chatgpt.com/';
  window.open(url, '_blank');
  copied.then(() => toast(prompt.length < 6000 ? 'Opening ChatGPT…' : 'Copied. Paste it into ChatGPT.')).catch(() => toast('Opening ChatGPT…'));
}

/* exports */
const base = () => (current.name || 'transcript').replace(/[\\/:*?"<>|]+/g, '').slice(0, 80) || 'transcript';
async function deliver(blob, name) {
  const file = new File([blob], name, { type: blob.type });
  if (mobile && navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  const u = URL.createObjectURL(blob), l = document.createElement('a'); l.href = u; l.download = name; document.body.append(l); l.click(); l.remove(); setTimeout(() => URL.revokeObjectURL(u), 4000);
}
const ts = (s, sep) => { s = Math.max(0, s || 0); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = Math.floor(s % 60), ms = Math.round((s % 1) * 1000);
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' + String(x).padStart(2, '0') + sep + String(ms).padStart(3, '0'); };
function cues(lines) { return lines.map((s, i) => ({ s: s.start, e: s.end || (lines[i + 1] ? lines[i + 1].start : s.start + 4), t: s.text })); }
document.querySelectorAll('[data-x]').forEach(b => b.onclick = async () => {
  const x = b.dataset.x; sheet('actions', false);
  if (x === 'audio') { if (!current.audio) { toast('No audio saved for this one.'); return; } return deliver(current.audio, base() + (/mp4|m4a/.test(current.audio.type) ? '.m4a' : /mpeg/.test(current.audio.type) ? '.mp3' : '.webm')); }
  if (!ready()) return;
  const lines = linesFor().length ? linesFor() : current.segments;
  if (x === 'txt') return deliver(new Blob(['﻿' + plain(lines)], { type: 'text/plain;charset=utf-8' }), base() + '.txt');
  if (x === 'srt') return deliver(new Blob([cues(lines).map((c, i) => (i + 1) + '\n' + ts(c.s, ',') + ' --> ' + ts(c.e, ',') + '\n' + c.t + '\n').join('\n')], { type: 'application/x-subrip' }), base() + '.srt');
  if (x === 'vtt') return deliver(new Blob(['WEBVTT\n\n' + cues(lines).map(c => ts(c.s, '.') + ' --> ' + ts(c.e, '.') + '\n' + c.t + '\n').join('\n')], { type: 'text/vtt' }), base() + '.vtt');
  if (x === 'docx') return deliver(docx(current.name, lines), base() + '.docx');
  if (x === 'pdf') { const was = editing; editing = false; renderLines(); setTimeout(() => { window.print(); if (was) { editing = true; renderLines(); } }, 50); }
});

/* tiny Word (.docx) writer */
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = u => { let c = 0xFFFFFFFF; for (let i = 0; i < u.length; i++) c = CRC[(c ^ u[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
function zip(files) {
  const enc = new TextEncoder(), parts = [], dir = []; let off = 0;
  for (const [name, text] of files) {
    const n = enc.encode(name), d = enc.encode(text), c = crc32(d);
    const h = new DataView(new ArrayBuffer(30)); h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint32(14, c, true); h.setUint32(18, d.length, true); h.setUint32(22, d.length, true); h.setUint16(26, n.length, true);
    parts.push(h.buffer, n, d);
    const e = new DataView(new ArrayBuffer(46)); e.setUint32(0, 0x02014b50, true); e.setUint16(4, 20, true); e.setUint16(6, 20, true); e.setUint16(8, 0x0800, true); e.setUint32(16, c, true); e.setUint32(20, d.length, true); e.setUint32(24, d.length, true); e.setUint16(28, n.length, true); e.setUint32(42, off, true);
    dir.push(e.buffer, n); off += 30 + n.length + d.length;
  }
  const size = dir.reduce((s, p) => s + (p.byteLength || p.length), 0);
  const end = new DataView(new ArrayBuffer(22)); end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, size, true); end.setUint32(16, off, true);
  return new Blob([...parts, ...dir, end.buffer], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
}
function docx(title, lines) {
  const x = t => esc(t).replace(/&#39;/g, '&apos;');
  const para = (t, opts = {}) => { const rtl = /[؀-ۿ]/.test(t);
    return '<w:p><w:pPr>' + (rtl ? '<w:bidi/>' : '') + (opts.h ? '<w:spacing w:after="200"/>' : '') + '</w:pPr>' + (opts.time ? '<w:r><w:rPr><w:color w:val="4A2BD6"/><w:sz w:val="18"/></w:rPr><w:t xml:space="preserve">' + opts.time + '  </w:t></w:r>' : '') + '<w:r><w:rPr>' + (rtl ? '<w:rtl/>' : '') + (opts.h ? '<w:b/><w:sz w:val="32"/>' : '<w:sz w:val="24"/><w:szCs w:val="24"/>') + '</w:rPr><w:t xml:space="preserve">' + x(t) + '</w:t></w:r></w:p>'; };
  const body = para(title, { h: true }) + lines.map(s => para(s.text, { time: fmt(s.start) })).join('');
  return zip([
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
    ['word/document.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' + body + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1200" w:right="1200" w:bottom="1200" w:left="1200"/></w:sectPr></w:body></w:document>']
  ]);
}

/* ---------- usage ---------- */
let usageCache = store.get('scribe-usage', null);
const hm = s => { const m = Math.round((s || 0) / 60); return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + (m % 60) + ' min'; };
function urow(label, used, limit, fmtv) {
  const pct = limit ? Math.min(100, used / limit * 100) : 0;
  return '<div class="urow"><div class="row"><span>' + esc(label) + '</span><b>' + esc(fmtv(used)) + ' of ' + esc(fmtv(limit)) + '</b></div><div class="ubar"><i class="' + (pct >= 90 ? 'full' : pct >= 70 ? 'hi' : '') + '" style="width:' + pct.toFixed(1) + '%"></i></div></div>';
}
function renderUsage() {
  const u = usageCache, b = $('uBody');
  if (!u) { b.innerHTML = '<div class="empty">' + (server() && S.key ? 'Loading…' : 'Add your server in Settings to see usage.') + '</div>'; return; }
  const L = u.limits, min = s => Math.round(s / 60) + ' min', n = v => Math.round(v).toLocaleString();
  let groqNote = '';
  const g = u.groq_audio;
  if (g && g['x-ratelimit-remaining-audio-seconds'] && u.now - g.at < 3600) groqNote = '<p class="muted small">Groq reported ' + min(+g['x-ratelimit-remaining-audio-seconds']) + ' left at your last transcription.</p>';
  b.innerHTML =
    (u.cohere ? '<div class="ucard"><h3>Arabic & mixed · Cohere free key</h3>' + urow('Calls this month', u.month.co || 0, L.cohere_month || 1000, n) + '<p class="muted small">Each call is about 2 minutes of audio. When calls run out, Scribe uses Whisper instead.</p></div>' : '') +
    '<div class="ucard"><h3>' + (u.cohere ? 'English & backup · Groq free plan' : 'Transcription · Groq free plan') + '</h3>' + urow('Last hour', u.audio_hour, L.audio_hour, min) + urow('Last 24 hours', u.audio_day, L.audio_day, min) + groqNote + '</div>' +
    '<div class="ucard"><h3>Translation · last 24 hours</h3>' + urow('Requests', u.chat_requests_day, L.chat_requests_day, n) + urow('Tokens', u.chat_tokens_day, L.chat_tokens_day, n) + '</div>' +
    '<div class="ucard"><h3>This month</h3><div class="urow"><div class="row"><span>Audio transcribed</span><b>' + esc(hm(u.month.a)) + '</b></div></div><div class="urow"><div class="row"><span>Jobs</span><b>' + n(u.month.jobs) + '</b></div></div>' +
      urow('Server cost (estimate)', u.month.c, L.modal_credit, v => '$' + v.toFixed(v < 0.1 ? 3 : 2)) +
      '<p class="muted small">Modal gives $1 of free credit a month. For the exact balance, open modal.com → Settings → Usage.</p></div>' +
    '<p class="muted small">Updated ' + new Date(u.now * 1000).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) + '. Groq limits: about 2 hours of audio per hour and 8 hours per day.</p>';
}
async function loadUsage() {
  renderUsage();
  if (!server() || !S.key) return;
  try { usageCache = await api('/usage'); store.set('scribe-usage', usageCache); renderUsage(); renderLists(); }
  catch (e) { if (!usageCache) $('uBody').innerHTML = '<div class="note err">' + esc(e.message) + '</div>'; else toast('Couldn\'t refresh: ' + e.message); }
}
$('uRefresh').onclick = loadUsage;

/* ---------- menu & settings ---------- */
$('menuBtn').onclick = () => sheet('menu', true);
$('menuClose').onclick = () => sheet('menu', false);
document.querySelectorAll('#menu a').forEach(l => l.addEventListener('click', () => sheet('menu', false)));
const goNew = () => { sheet('menu', false); location.hash = '#home'; scrollTo(0, 0); };
$('newBtn').onclick = goNew; $('menuNew').onclick = goNew;
function openSettings(msg) {
  sheet('menu', false);
  $('sName').value = S.name; $('sServer').value = S.server; $('sKey').value = S.key; $('sMsg').textContent = msg || '';
  sheet('settings', true);
}
$('setBtn').onclick = () => openSettings(); $('menuSet').onclick = () => openSettings();
const readSettings = () => { S.name = $('sName').value.trim(); S.server = $('sServer').value.trim(); S.key = $('sKey').value; saveS(); };
$('sSave').onclick = () => { readSettings(); sheet('settings', false); if (server() && S.key) banner(''); renderLists(); poll(); toast('Saved'); };
$('sTest').onclick = async () => {
  readSettings(); $('sMsg').textContent = 'Checking…';
  if (!server() || !S.key) { $('sMsg').textContent = 'Fill in the server address and password.'; return; }
  try { await api('/ping'); $('sMsg').textContent = '✓ Connected to your server.'; banner(''); poll(); }
  catch (e) { $('sMsg').textContent = /fetch|network|load/i.test(e.message) ? 'Couldn\'t reach the server. Check the address.' : e.message; }
};

/* ---------- routing ---------- */
function route() {
  const h = location.hash || '#home';
  const id = h.startsWith('#r-') ? h.slice(3) : null;
  $('v-home').hidden = !(h === '#home' || (!id && h !== '#recordings' && h !== '#usage'));
  $('v-recordings').hidden = h !== '#recordings';
  $('v-usage').hidden = h !== '#usage';
  $('v-rec').hidden = !id;
  document.querySelectorAll('.drawer .nav').forEach(n => n.classList.toggle('on', n.getAttribute('href') === h));
  if (id) openRec(id); else { current = null; a.pause(); $('player').hidden = true; renderLists(); if (h === '#usage') loadUsage(); }
  scrollTo(0, 0);
}
async function refresh() { if (current) { const r = await getRec(current.id); if (r) { current = r; renderRec(); } } renderLists(); }
addEventListener('hashchange', route);

/* ---------- start ---------- */
(async () => {
  try { // bring over transcripts from the earlier version of Scribe
    const old = store.get('scribe-history', null);
    if (old && old.length) { for (const t of old) await putRec({ id: 'r' + t.id, name: t.name, created: t.ts, source: 'file', language: '', audio: null, duration: t.dur, status: 'done', segments: t.lines.map(l => ({ start: l.start, end: null, text: l.text })), tr: {} }); localStorage.removeItem('scribe-history'); }
  } catch (e) {}
  if (!server() || !S.key) banner('One-time setup: open Settings and add your server address and password.');
  route(); poll();
})();
}
