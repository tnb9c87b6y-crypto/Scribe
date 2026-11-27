import { pipeline, env } from './vendor/transformers.min.js';

env.allowLocalModels = false;
env.useBrowserCache = true;
env.backends.onnx.wasm.wasmPaths = new URL('./vendor/', self.location.href).href;

let asr = null;
async function dispose() { if (asr && asr.dispose) { try { await asr.dispose(); } catch (e) {} } asr = null; }

self.onmessage = async e => {
  const m = e.data;
  try {
    if (m.type === 'load') {
      await dispose();
      asr = await pipeline('automatic-speech-recognition', m.cfg.id, { device: m.cfg.device, dtype: m.cfg.dtype,
        progress_callback: p => self.postMessage({ type: 'dl', p: { status: p.status, file: p.file, loaded: p.loaded, total: p.total } }) });
      self.postMessage({ type: 'ok' });
    } else if (m.type === 'dispose') {
      await dispose(); self.postMessage({ type: 'ok' });
    } else if (m.type === 'chunk') {
      const out = await asr(m.audio, m.opts);
      self.postMessage({ type: 'ok', text: out.text, chunks: out.chunks });
    }
  } catch (err) { self.postMessage({ type: 'error', message: String((err && err.message) || err) }); }
};
