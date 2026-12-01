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
COHERE = "https://api.cohere.com/v2/audio/transcriptions"
COHERE_MODEL = "cohere-transcribe-arabic-07-2026"
# Cohere returns plain text, so audio is sent in pieces cut at natural pauses (min/max seconds per piece).
PIECE_MIN, PIECE_MAX = 60.0, 120.0
LLM_MODEL = "openai/gpt-oss-120b"

image = modal.Image.debian_slim(python_version="3.11").apt_install("ffmpeg").pip_install("requests==2.32.3", "yt-dlp")
web_image = modal.Image.debian_slim(python_version="3.11").pip_install("fastapi[standard]==0.115.5", "python-multipart==0.0.17")

app = modal.App(APP_NAME)
key_secret = modal.Secret.from_name("scribe-key")
usage = modal.Dict.from_name("scribe-usage", create_if_missing=True)

# Modal prices (per CPU core-second and per GiB-second) and this server's size, for the cost estimate.
CPU_RATE, MEM_RATE = 0.0000131, 0.00000667
ENGINE_CPU, ENGINE_MEM_GIB, IDLE_SECONDS = 1.0, 1.0, 15


class CohereUnavailable(Exception):
    pass


def log_usage(kind: str, audio_sec: float, wall: float, requests: int = 0, tokens: int = 0, cohere: int = 0, groq_audio=None):
    """Keeps an overall tally (all devices) for the app's Usage screen."""
    import datetime
    import random
    import time
    now = time.time()
    cost = (wall + IDLE_SECONDS) * (ENGINE_CPU * CPU_RATE + ENGINE_MEM_GIB * MEM_RATE)
    try:
        usage.put("e:%d:%03d" % (now * 1000, random.randint(0, 999)),
                  {"t": now, "k": kind, "a": audio_sec, "ga": audio_sec if groq_audio is None else groq_audio,
                   "c": cost, "r": requests, "tok": tokens, "co": cohere})
        mk = "m:" + datetime.datetime.utcnow().strftime("%Y-%m")
        m = usage.get(mk) or {"a": 0.0, "jobs": 0, "tr": 0, "c": 0.0}
        m["co"] = m.get("co", 0) + cohere
        m["a"] += audio_sec
        m["c"] += cost
        m["jobs"] += 1
        m["tr"] += 1 if kind == "translate" else 0
        usage.put(mk, m)
    except Exception:
        pass


def clean(t: str) -> str:
    """Removes the endless repeats Whisper sometimes produces."""
    t = re.sub(r"(.{1,20}?)\1{3,}", r"\1", t, flags=re.S)
    return re.sub(r"\s{2,}", " ", t).strip()


def paragraphs(segs):
    """Joins Whisper's short pieces into readable sentences and paragraphs, keeping start times."""
    out = []
    for s in segs:
        if out:
            p = out[-1]
            gap = s["start"] - (p["end"] or p["start"])
            ends = p["text"].rstrip().endswith((".", "?", "!", "؟", "。"))
            if gap < 2.0 and len(p["text"]) < 320 and not (ends and len(p["text"]) >= 140):
                p["text"] = (p["text"] + " " + s["text"]).strip()
                p["end"] = s["end"]
                continue
        out.append(dict(s))
    return out


@app.cls(image=image, secrets=[key_secret], cpu=ENGINE_CPU, memory=1024, timeout=3600, scaledown_window=IDLE_SECONDS)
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
            try:
                limits = {k.lower(): v for k, v in r.headers.items() if k.lower().startswith("x-ratelimit")}
                if limits:
                    limits["at"] = time.time()
                    usage.put("groq-audio" if path.startswith("/audio") else "groq-chat", limits)
            except Exception:
                pass
            return r.json()
        raise ValueError("Groq's free limit is busy right now (about 2 hours of audio per hour). Try again a bit later.")

    def _run(self, cmd):
        import subprocess
        return subprocess.run(cmd, capture_output=True, check=True, text=True).stdout

    def _transcribe_file(self, path: str, language: str):
        """Cohere Transcribe Arabic for Arabic and mixed speech; Whisper (Groq) for English or as a fallback."""
        self._cohere_calls = 0
        if language != "english" and os.environ.get("COHERE_API_KEY"):
            try:
                return self._cohere_file(path)
            except CohereUnavailable as e:
                res = self._whisper_file(path, language)
                res["note"] = str(e) + " This one was transcribed with Whisper instead."
                return res
        return self._whisper_file(path, language)

    def _cohere(self, piece: str) -> str:
        import time
        import requests
        calls = [t for t in getattr(self, "_recent", []) if time.time() - t < 60]
        if len(calls) >= 5:  # free key: 5 requests a minute
            time.sleep(max(0.0, 60.5 - (time.time() - calls[0])))
        for attempt in range(5):
            with open(piece, "rb") as f:
                try:
                    r = requests.post(COHERE, headers={"Authorization": "Bearer " + os.environ["COHERE_API_KEY"]}, timeout=300,
                                      files={"file": ("audio.ogg", f, "audio/ogg")},
                                      data={"model": COHERE_MODEL, "language": "ar", "temperature": "0"})
                except requests.RequestException:
                    time.sleep(5)
                    continue
            self._recent = [t for t in calls if time.time() - t < 60] + [time.time()]
            calls = self._recent
            if r.status_code in (401, 403, 498):
                raise CohereUnavailable("Cohere rejected the API key.")
            if r.status_code == 429:
                if attempt >= 3:
                    raise CohereUnavailable("Cohere's free monthly limit seems to be used up.")
                time.sleep(20)
                continue
            if r.status_code >= 500:
                time.sleep(5)
                continue
            if not r.ok:
                raise CohereUnavailable("Cohere couldn't process this audio (" + str(r.status_code) + ").")
            self._cohere_calls += 1
            return (r.json() or {}).get("text") or ""
        raise CohereUnavailable("Cohere isn't responding right now.")

    def _cohere_file(self, path: str):
        import subprocess
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            wav = os.path.join(d, "all.wav")
            try:
                self._run(["ffmpeg", "-nostdin", "-i", path, "-vn", "-ac", "1", "-ar", "16000", wav])
            except Exception:
                raise ValueError("Couldn't read that file. Try an audio or video file such as m4a, mp3, wav or mp4.")
            total = float(self._run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", wav]).strip() or 0)
            if total < 0.3:
                raise ValueError("The recording is empty.")
            log = subprocess.run(["ffmpeg", "-nostdin", "-i", wav, "-af", "silencedetect=noise=-35dB:d=0.35", "-f", "null", "-"],
                                 capture_output=True, text=True).stderr
            starts = [float(x) for x in re.findall(r"silence_start: ([\d.]+)", log)]
            ends = [float(x) for x in re.findall(r"silence_end: ([\d.]+)", log)]
            pauses = [(a + b) / 2 for a, b in zip(starts, ends)]
            cuts, s = [0.0], 0.0
            while total - s > PIECE_MAX:
                options = [m for m in pauses if s + PIECE_MIN < m <= s + PIECE_MAX]
                s = max(options) if options else s + PIECE_MAX
                cuts.append(s)
            cuts.append(total)
            segs = []
            piece = os.path.join(d, "piece.ogg")
            for a, b in zip(cuts, cuts[1:]):
                if b - a < 0.3:
                    continue
                self._run(["ffmpeg", "-nostdin", "-y", "-ss", "%.3f" % a, "-t", "%.3f" % (b - a), "-i", wav,
                           "-c:a", "libopus", "-b:a", "32k", piece])
                text = clean(self._cohere(piece))
                if not text:
                    continue
                # Sentence times are estimated from their position inside the piece.
                parts = [x.strip() for x in re.split(r"(?<=[.!?؟。])\s+", text) if x.strip()]
                size, pos = sum(len(x) for x in parts) or 1, 0
                for x in parts:
                    st = a + (b - a) * pos / size
                    pos += len(x)
                    segs.append({"start": st, "end": a + (b - a) * pos / size, "text": x})
            return {"duration": total, "segments": paragraphs(segs), "engine": "cohere"}

    def _whisper_file(self, path: str, language: str):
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
                with open(p, "rb") as f:
                    res = self._groq("/audio/transcriptions", files={"file": ("audio.ogg", f, "audio/ogg")}, data=form)
                for s in res.get("segments") or [{"start": 0, "end": dur, "text": res.get("text", "")}]:
                    text = clean(s.get("text") or "")
                    if text:
                        segs.append({"start": off + float(s.get("start") or 0), "end": off + float(s.get("end") or 0), "text": text})
                off += dur
            return {"duration": off, "segments": paragraphs(segs)}

    @modal.method()
    def transcribe(self, data: bytes, language: str = ""):
        import tempfile
        import time
        t0 = time.time()
        try:
            with tempfile.NamedTemporaryFile(suffix=".bin") as f:
                f.write(data)
                f.flush()
                res = self._transcribe_file(f.name, language)
            log_usage("audio", res["duration"], time.time() - t0, cohere=getattr(self, "_cohere_calls", 0),
                      groq_audio=0.0 if res.get("engine") == "cohere" else res["duration"])
            return res
        except ValueError:
            raise
        except Exception as e:
            raise ValueError("Server problem: " + type(e).__name__ + ": " + (str(e).strip() or repr(e))[:400])

    @modal.method()
    def youtube(self, url: str, language: str = ""):
        import time
        t0 = time.time()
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
            log_usage("youtube", res["duration"], time.time() - t0, cohere=getattr(self, "_cohere_calls", 0),
                      groq_audio=0.0 if res.get("engine") == "cohere" else res["duration"])
            return res

    @modal.method()
    def translate(self, texts: list, target: str):
        import json
        if target not in ("en", "ar"):
            raise ValueError("Target must be 'en' or 'ar'.")
        import time
        t0, reqs, toks = time.time(), 0, 0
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
            reqs += 1
            toks += int((res.get("usage") or {}).get("total_tokens") or 0)
            try:
                lines = json.loads(res["choices"][0]["message"]["content"])["lines"]
            except Exception:
                lines = []
            lines = [str(x) for x in lines][:len(batch)]
            out += lines + batch[len(lines):]
        log_usage("translate", 0.0, time.time() - t0, reqs, toks)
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

    @web.get("/usage")
    def get_usage(x_scribe_key: str = Header(None)):
        check(x_scribe_key)
        import datetime
        import time
        now = time.time()
        hour = day = 0.0
        chat_req = chat_tok = jobs_day = 0
        for k, v in list(usage.items()):
            if not str(k).startswith("e:"):
                continue
            age = now - float(v.get("t", 0))
            if age > 2 * 86400:
                usage.pop(k, None)
                continue
            if age <= 3600:
                hour += v.get("ga", v.get("a", 0))
            if age <= 86400:
                day += v.get("ga", v.get("a", 0))
                chat_req += v.get("r", 0)
                chat_tok += v.get("tok", 0)
                jobs_day += 1
        month = usage.get("m:" + datetime.datetime.utcnow().strftime("%Y-%m")) or {"a": 0, "jobs": 0, "tr": 0, "c": 0}
        return {
            "audio_hour": hour, "audio_day": day, "jobs_day": jobs_day,
            "chat_requests_day": chat_req, "chat_tokens_day": chat_tok,
            "month": month, "groq_audio": usage.get("groq-audio"), "groq_chat": usage.get("groq-chat"),
            "limits": {"audio_hour": 7200, "audio_day": 28800, "chat_requests_day": 1000, "chat_tokens_day": 200000, "modal_credit": 1.0, "cohere_month": 1000},
            "cohere": bool(os.environ.get("COHERE_API_KEY")),
            "now": now,
        }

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
