"""Scribe's private transcription server, running on Modal.

Deployed automatically by .github/workflows/deploy-server.yml.
Everything is protected by the SCRIBE_KEY password; audio is processed and then discarded.
"""
import os
import re
import modal

APP_NAME = "scribe"
WHISPER = "openai/whisper-large-v3-turbo"
TO_EN = "Helsinki-NLP/opus-mt-ar-en"
TO_AR = "Helsinki-NLP/opus-mt-en-ar"


def download_models():
    from huggingface_hub import snapshot_download
    for m in (WHISPER, TO_EN, TO_AR):
        snapshot_download(m, ignore_patterns=["*.msgpack", "*.h5", "*.ot", "flax_*", "tf_*"])


gpu_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg")
    .pip_install(
        "torch==2.5.1", "transformers==4.46.3", "accelerate==1.1.1", "sentencepiece==0.2.0",
        "sacremoses==0.1.1", "huggingface_hub==0.26.2", "numpy<2", "yt-dlp",
    )
    .run_function(download_models)
)
web_image = modal.Image.debian_slim(python_version="3.11").pip_install("fastapi[standard]==0.115.5", "python-multipart==0.0.17")

app = modal.App(APP_NAME)
key_secret = modal.Secret.from_name("scribe-key")


def clean(t: str) -> str:
    """Removes the endless repeats Whisper sometimes produces."""
    t = re.sub(r"(.{1,20}?)\1{3,}", r"\1", t, flags=re.S)
    return re.sub(r"\s{2,}", " ", t).strip()


@app.cls(gpu="T4", image=gpu_image, timeout=3600, scaledown_window=90)
class Engine:
    @modal.enter()
    def load(self):
        import torch
        from transformers import pipeline
        self.asr = pipeline("automatic-speech-recognition", model=WHISPER, torch_dtype=torch.float16, device="cuda:0")
        self.tr = {
            "en": pipeline("translation", model=TO_EN, device="cuda:0"),
            "ar": pipeline("translation", model=TO_AR, device="cuda:0"),
        }

    def _decode(self, path: str):
        import subprocess
        import numpy as np
        raw = subprocess.run(
            ["ffmpeg", "-nostdin", "-i", path, "-ac", "1", "-ar", "16000", "-f", "f32le", "-"],
            capture_output=True, check=True,
        ).stdout
        return np.frombuffer(raw, np.float32).copy()

    def _transcribe_file(self, path: str, language: str):
        audio = self._decode(path)
        if audio.size < 1600:
            raise ValueError("The recording is empty or too short.")
        gen = {"task": "transcribe", "no_repeat_ngram_size": 6}
        if language in ("arabic", "english"):
            gen["language"] = language
        out = self.asr({"raw": audio, "sampling_rate": 16000}, chunk_length_s=30, batch_size=8,
                       return_timestamps=True, generate_kwargs=gen)
        segs = []
        for c in out.get("chunks") or [{"timestamp": (0, audio.size / 16000), "text": out.get("text", "")}]:
            text = clean(c.get("text") or "")
            if not text:
                continue
            s, e = c.get("timestamp") or (0, None)
            segs.append({"start": float(s or 0), "end": float(e) if e is not None else None, "text": text})
        return {"duration": audio.size / 16000, "segments": segs}

    @modal.method()
    def transcribe(self, data: bytes, language: str = ""):
        import tempfile
        with tempfile.NamedTemporaryFile(suffix=".bin") as f:
            f.write(data)
            f.flush()
            return self._transcribe_file(f.name, language)

    @modal.method()
    def youtube(self, url: str, language: str = ""):
        import tempfile
        import glob
        import yt_dlp
        with tempfile.TemporaryDirectory() as d:
            opts = {"format": "bestaudio/best", "outtmpl": os.path.join(d, "audio.%(ext)s"),
                    "quiet": True, "noplaylist": True, "no_warnings": True}
            try:
                with yt_dlp.YoutubeDL(opts) as y:
                    info = y.extract_info(url, download=True)
            except Exception as e:
                raise ValueError("YouTube didn't allow the download from the server. Try another video, "
                                 "or download the audio and upload it instead. (" + str(e)[:160] + ")")
            files = glob.glob(os.path.join(d, "audio.*"))
            if not files:
                raise ValueError("Couldn't get the audio from that video.")
            res = self._transcribe_file(files[0], language)
            res["title"] = info.get("title") or "YouTube video"
            return res

    @modal.method()
    def translate(self, texts: list, target: str):
        if target not in self.tr:
            raise ValueError("Target must be 'en' or 'ar'.")
        out = []
        for i in range(0, len(texts), 16):
            batch = [t[:1500] for t in texts[i:i + 16]]
            res = self.tr[target](batch, max_length=512)
            out += [r["translation_text"] for r in res]
        return out


@app.function(image=web_image, secrets=[key_secret])
@modal.concurrent(max_inputs=50)
@modal.asgi_app(label="scribe-api")
def api():
    import hmac
    from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
    from fastapi.middleware.cors import CORSMiddleware
    from pydantic import BaseModel

    web = FastAPI(title="Scribe")
    web.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

    def check(key):
        if not key or not hmac.compare_digest(key, os.environ["SCRIBE_KEY"]):
            raise HTTPException(401, "Wrong password.")

    class YouTubeIn(BaseModel):
        url: str
        language: str = ""

    class TranslateIn(BaseModel):
        texts: list[str]
        target: str

    @web.get("/ping")
    def ping(x_scribe_key: str = Header(None)):
        check(x_scribe_key)
        return {"ok": True}

    @web.post("/transcribe")
    def transcribe(file: UploadFile = File(...), language: str = Form(""), x_scribe_key: str = Header(None)):
        check(x_scribe_key)
        data = file.file.read()
        if not data:
            raise HTTPException(400, "Empty file.")
        return {"job": Engine().transcribe.spawn(data, language).object_id}

    @web.post("/youtube")
    def youtube(body: YouTubeIn, x_scribe_key: str = Header(None)):
        check(x_scribe_key)
        if not re.match(r"^https?://(www\.|m\.|music\.)?(youtube\.com|youtu\.be)/", body.url.strip()):
            raise HTTPException(400, "That doesn't look like a YouTube link.")
        return {"job": Engine().youtube.spawn(body.url.strip(), body.language).object_id}

    @web.post("/translate")
    def translate(body: TranslateIn, x_scribe_key: str = Header(None)):
        check(x_scribe_key)
        return {"job": Engine().translate.spawn(body.texts, body.target).object_id}

    @web.get("/jobs/{job_id}")
    def job(job_id: str, x_scribe_key: str = Header(None)):
        check(x_scribe_key)
        from modal.exception import OutputExpiredError, TimeoutError as NotReady
        try:
            result = modal.FunctionCall.from_id(job_id).get(timeout=0)
        except OutputExpiredError:
            return {"status": "failed", "error": "This job expired. Please transcribe again."}
        except NotReady:
            return {"status": "running"}
        except Exception as e:
            return {"status": "failed", "error": str(e)[:400]}
        return {"status": "done", "result": result}

    return web
