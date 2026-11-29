import { pipeline, env } from './vendor/transformers.min.js';

env.allowLocalModels = false;
env.useBrowserCache = true;
env.backends.onnx.wasm.wasmPaths = new URL('./vendor/', self.location.href).href;

let asr = null;
async function dispose() { if (asr && asr.dispose) { try { await asr.dispose(); } catch (e) {} } asr = null; }

// Streams each model file straight into storage, so the phone never holds a whole file in memory.
async function prefetch(id, files) {
  const cache = await caches.open('transformers-cache');
  const urls = files.map(f => env.remoteHost.replace(/\/?$/, '/') + id + '/resolve/main/' + f);
  const todo = [];
  for (let i = 0; i < files.length; i++) if (!(await cache.match(urls[i]))) todo.push(i);
  const sizes = {};
  for (const i of todo) {
    try { const r = await fetch(urls[i], { method: 'HEAD' }); sizes[i] = +r.headers.get('content-length') || 0; } catch (e) { sizes[i] = 0; }
    self.postMessage({ type: 'dl', p: { status: 'progress', file: files[i], loaded: 0, total: sizes[i] || 1 } });
  }
  for (const i of todo) {
    const res = await fetch(urls[i]);
    if (!res.ok || !res.body) throw new Error('Download failed (' + res.status + ') for ' + files[i]);
    const total = +res.headers.get('content-length') || sizes[i] || 1;
    let loaded = 0, last = 0;
    const counter = new TransformStream({ transform(chunk, ctl) {
      loaded += chunk.byteLength;
      const now = Date.now();
      if (now - last > 400) { last = now; self.postMessage({ type: 'dl', p: { status: 'progress', file: files[i], loaded, total } }); }
      ctl.enqueue(chunk);
    } });
    await cache.put(urls[i], new Response(res.body.pipeThrough(counter), { headers: { 'content-type': 'application/octet-stream', 'content-length': String(total) } }));
    self.postMessage({ type: 'dl', p: { status: 'progress', file: files[i], loaded: total, total } });
  }
}

self.onmessage = async e => {
  const m = e.data;
  try {
    if (m.type === 'load') {
      await dispose();
      asr = await pipeline('automatic-speech-recognition', m.cfg.id, { device: m.cfg.device, dtype: m.cfg.dtype,
        progress_callback: p => self.postMessage({ type: 'dl', p: { status: p.status, file: p.file, loaded: p.loaded, total: p.total } }) });
      self.postMessage({ type: 'ok' });
    } else if (m.type === 'prefetch') {
      await prefetch(m.id, m.files); self.postMessage({ type: 'ok' });
    } else if (m.type === 'dispose') {
      await dispose(); self.postMessage({ type: 'ok' });
    } else if (m.type === 'chunk') {
      const out = await asr(m.audio, m.opts);
      self.postMessage({ type: 'ok', text: out.text, chunks: out.chunks });
    }
  } catch (err) { self.postMessage({ type: 'error', message: String((err && err.message) || err) }); }
};
