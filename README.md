# ULTRON

ULTRON is a real-time Live Voice AI companion powered by Gemini Live (`gemini-3.8-live`). It operates exclusively in Live Voice Mode with an animated canvas core, live audio waveform visualizer overlaying a procedural spider web backdrop, and dark-red glassmorphism interface.

## Features

- **Live Voice Mode**: Real-time microphone input and conversational audio responses using Gemini Live API with interruption support.
- **Visual Feedback**: Central animated AI core with live audio waveform reaction, distinct listening, thinking, and speaking indicators.
- **Built-in Tools**: Personal memory persistence, live Web Search, date/time, and countdown timers.
- **Safety**: Explicit confirmation workflow before executing sensitive actions (clearing memories, ending sessions).
- **Audio Feedback**: Subtle activation sound cues and Web Audio API synthesizer.

## Environment Setup

Copy `.env.example` to `.env` (loaded automatically, Node 20.12+):

```env
GEMINI_API_KEY=your_gemini_api_key
PORT=3000
# Optional: extra allowed Origins for the /live WebSocket (comma separated).
# The server's own host is always allowed.
ALLOWED_ORIGINS=
# Optional: where per-user memories are stored (default ./data/memories.json)
MEMORY_FILE=
# Optional: override models (defaults: gemini-3.8-live / gemini-3.8-flash)
LIVE_MODEL=
SEARCH_MODEL=
```

In Google AI Studio Build, `GEMINI_API_KEY` is provided automatically via `MAJOR_CAPABILITY_SERVER_SIDE_GEMINI_API`.

## Reliability Notes

- Long calls stay alive: context window compression is on, and the server keeps Gemini's session-resumption handle (valid ~2h) so a dropped connection resumes the same conversation. Starting a new call, changing voice, or hanging up starts fresh.
- The browser retries up to 8 times with backoff, and reconnects if the server goes silent for 40 seconds.
- Microphone capture uses an AudioWorklet (`/mic-worklet.js`), with a ScriptProcessor fallback for older browsers.

## Security Notes

- `/live` only accepts WebSocket connections from allowed Origins, with a per-IP cap on open connections (4) and on session starts (10/min).
- Memories are stored per browser (random `clientId` kept in localStorage), never shared between visitors.
- Destructive actions (delete memory, end session) need real user approval: an on-screen Confirm tap, or the user speaking after the request was raised. The model cannot approve on its own.

## Running Locally

```bash
# Install dependencies
npm install

# Start the dev server
npm start
```