# ULTRON

ULTRON is a real-time Live Voice and Chat AI companion powered by Gemini (`gemini-4-live` / `gemini-4-hydrogen`). It features an animated canvas core, cosmic starfield backdrop, procedural audio-reactive spider web, dynamic greeting, and dark-red glassmorphism interface.

## Features

- **Live Voice Mode**: Real-time microphone input and conversational audio responses using Gemini Live API with interruption support.
- **Visual Feedback**: Central animated AI core with live audio waveform reaction, microphone button audio visualizer, and distinct listening, thinking, and speaking indicators.
- **Built-in Tools**: Personal memory persistence, live Web Search, date/time, and countdown timers.
- **Safety**: Explicit confirmation workflow before executing sensitive actions (clearing memories, ending sessions).
- **Audio Feedback**: Subtle activation sound cues and Web Audio API synthesizer.

## Backend Configuration

ULTRON starts without requiring environment variables. All backend settings are centralized at the top of `server.js`:

- `GEMINI_API_KEY`: Set your Gemini API key directly in `server.js` (or rely on the managed Gemini key when hosted in AI Studio).
- `SERVER_CONFIG`: Holds safe defaults for port (`3000`), Gemini models (`gemini-4-live`, `gemini-4-hydrogen`), local persistent JSON memory storage (`./data/memories.json`), and optional `trustedOrigins`.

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