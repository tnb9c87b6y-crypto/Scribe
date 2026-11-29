# Scribe

Your own transcription app for Arabic, English and mixed speech, modelled on WhisperAI.

- **App** (this folder): runs on GitHub Pages. Install it from Safari or Chrome with *Add to Home Screen*.
- **Server** (`server/`): your private Whisper large-v3-turbo server on Modal. It handles transcription, YouTube and translation.
  It deploys automatically through GitHub Actions using three repository secrets: `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET`, `SCRIBE_KEY`.

Recordings and transcripts are stored on your device. Audio sent to the server is processed and then discarded.
