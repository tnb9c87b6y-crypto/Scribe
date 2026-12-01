# Scribe

Your own transcription app for Arabic, English and mixed speech, modelled on WhisperAI.

- **App** (this folder): runs on GitHub Pages. Install it from Safari or Chrome with *Add to Home Screen*.
- **Server** (`server/`): a small Modal server (no GPU) that prepares audio, downloads YouTube audio, and uses Groq's free API for Whisper large-v3 transcription and translation.
  It deploys automatically through GitHub Actions using repository secrets: `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET`, `SCRIBE_KEY`, `GROQ_API_KEY`, and optionally `COHERE_API_KEY` (Cohere Transcribe Arabic for Arabic and mixed speech).

Recordings and transcripts are stored on your device. Audio sent to the server is processed and then discarded.
