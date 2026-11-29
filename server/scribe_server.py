"""Scribe's private transcription server, running on Modal (no GPU needed).

Speech recognition (Whisper large-v3) and translation run on Groq's free API.

Deployed automatically by .github/workflows/deploy-server.yml.
Everything is protected by the SCRIBE_KEY password; audio is processed and then discarded.
"""
import os
import re
import modal

APP_NAME = "scribe"
GROQ = "https://api.groq.com/openai/v1"
ASR_MODEL = "whisper-large-v3"
LLM_MODEL = "openai/gpt-oss-120b"
# A short mixed sample nudges Whisper to keep English words in English inside Arabic speech.
MIXED_HINT = "هلق رح نحكي عن الـ KYC review و الـ source of funds، okay؟"

image = modal.Image.debian_slim(python_version="3.11").apt_install("ffmpeg").pip_install("requests==2.32.3", "yt-dlp")
web_image = modal.Image.debian_slim(python_version="3.11").pip_install("fastapi[standard]==0.115.5", "python-multipart==0.0.17")

app = modal.App(APP_NAME)
key_secret = modal.Secret.from_name("scribe-key")


def clean(t: str) -> str:
    """Removes the endless repeats Whisper sometimes produces."""
    t = re.sub(r"(.{1,20}?)\1{3,}", r"\1", t, flags=re.S)
    return re.sub(r"\s{2,}", " ", t).strip()


@app.cls(image=image, secrets=[key_secret], cpu=2.0, memory=2048, timeout=3600, scaledown_window=60)
class Engine:
    def _groq(self, path, **kw):
        import time
        import requests
        for attempt in range(6):
            r = requests.post(GROQ + path, headers={"Authorization": "Bearer " + os.environ["GROQ_API_KEY"]}, timeout=300, **kw)
            if r.status_code == 429:
                time.sleep(min(float(r.headers.get("retry-after") or 20), 60))
                continue
            if r.status_code == 401:
                raise ValueError("Groq rejected the API key. Check the GROQ_API_KEY secret.")
            if not r.ok:
                raise ValueError("Groq error " + str(r.status_code) + ": " + r.text[:300])
            return r.json()
        raise ValueError("Groq's free limit is busy right now (about 2 hours of audio per hour). Try again a bit later.")

    def _run(self, cmd):
        import subprocess
        return subprocess.run(cmd, capture_output=True, check=True, text=True).stdout

    def _transcribe_file(self, path: str, language: str):
        import glob
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            # Small mono files in 10-minute parts keep every upload far below Groq's 25 MB limit.
            try:
                self._run(["ffmpeg", "-nostdin", "-i", path, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libopus", "-b:a", "24k",
                           "-f", "segment", "-segment_time", "600", "-reset_timestamps", "1", os.path.join(d, "part%03d.ogg")])
            except Exception:
                raise ValueError("Couldn't read that file. Try an audio or video file such as m4a, mp3, wav or mp4.")
            parts = sorted(glob.glob(os.path.join(d, "part*.ogg")))
            if not parts:
                raise ValueError("The recording is empty.")
            segs, off = [], 0.0
            for p in parts:
                dur = float(self._run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", p]).strip() or 0)
                if dur < 0.3:
                    continue
                form = {"model": ASR_MODEL, "response_format": "verbose_json", "temperature": "0"}
                if language == "arabic":
                    form["language"] = "ar"
                elif language == "english":
                    form["language"] = "en"
                if language != "english":
                    form["prompt"] = MIXED_HINT
                with open(p, "rb") as f:
                    res = self._groq("/audio/transcriptions", files={"file": ("audio.ogg", f, "audio/ogg")}, data=form)
                for s in res.get("segments") or [{"start": 0, "end": dur, "text": res.get("text", "")}]:
                    text = clean(s.get("text") or "")
                    if text and text.strip(" .،") != MIXED_HINT.strip(" .،"):
                        segs.append({"start": off + float(s.get("start") or 0), "end": off + float(s.get("end") or 0), "text": text})
                off += dur
            return {"duration": off, "segments": segs}

    @modal.method()
    def transcribe(self, data: bytes, language: str = ""):
        import tempfile
        try:
            with tempfile.NamedTemporaryFile(suffix=".bin") as f:
                f.write(data)
                f.flush()
                return self._transcribe_file(f.name, language)
        except ValueError:
            raise
        except Exception as e:
            raise ValueError("Server problem: " + type(e).__name__ + ": " + (str(e).strip() or repr(e))[:400])

    @modal.method()
    def youtube(self, url: str, language: str = ""):
        import glob
        import tempfile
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
        import json
        if target not in ("en", "ar"):
            raise ValueError("Target must be 'en' or 'ar'.")
        lang = "English" if target == "en" else "Arabic (natural Modern Standard Arabic)"
        out = []
        for i in range(0, len(texts), 25):
            batch = [t[:1200] for t in texts[i:i + 25]]
            res = self._groq("/chat/completions", json={
                "model": LLM_MODEL, "temperature": 0.2, "reasoning_effort": "low",
                "response_format": {"type": "json_object"},
                "messages": [
                    {"role": "system", "content": "You translate transcript lines that may mix Arabic and English. Translate every line fully into "
                     + lang + ". Keep names, numbers and meaning. Reply only with JSON: {\"lines\": [...]} containing exactly as many strings as the input, in the same order."},
                    {"role": "user", "content": json.dumps({"lines": batch}, ensure_ascii=False)},
                ]})
            try:
                lines = json.loads(res["choices"][0]["message"]["content"])["lines"]
            except Exception:
                lines = []
            lines = [str(x) for x in lines][:len(batch)]
            out += lines + batch[len(lines):]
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
        import builtins
        from modal.exception import OutputExpiredError, TimeoutError as ModalTimeout
        try:
            result = modal.FunctionCall.from_id(job_id).get(timeout=0)
        except OutputExpiredError:
            return {"status": "failed", "error": "This job expired. Please transcribe again."}
        except (ModalTimeout, builtins.TimeoutError):
            # "Not finished yet": the job is still running.
            return {"status": "running"}
        except Exception as e:
            msg = str(e).strip() or repr(e)
            return {"status": "failed", "error": (type(e).__name__ + ": " + msg)[:600]}
        return {"status": "done", "result": result}

    return web
