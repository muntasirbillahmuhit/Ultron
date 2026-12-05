# ULTRON

ULTRON is a real-time Live Voice AI companion powered by Gemini Live (`gemini-3.8-live`). It operates exclusively in Live Voice Mode with an animated canvas core, live audio waveform visualizer overlaying a procedural spider web backdrop, and dark-red glassmorphism interface.

## Features

- **Live Voice Mode**: Real-time microphone input and conversational audio responses using Gemini Live API with interruption support.
- **Visual Feedback**: Central animated AI core with live audio waveform reaction, distinct listening, thinking, and speaking indicators.
- **Built-in Tools**: YouTube channel stats, Calendar schedule management, personal memory persistence, live Web Search, and countdown timers.
- **Safety**: Explicit confirmation workflow before executing sensitive actions (deleting calendar events, clearing memories, ending sessions).
- **Audio Feedback**: Subtle activation sound cues and Web Audio API synthesizer.

## Environment Setup

The application only requires `GEMINI_API_KEY`:

```env
GEMINI_API_KEY=your_gemini_api_key
PORT=3000
```

In Google AI Studio Build, `GEMINI_API_KEY` is provided automatically via `MAJOR_CAPABILITY_SERVER_SIDE_GEMINI_API`.

## Running Locally

```bash
# Install dependencies
npm install

# Start the dev server
npm start
```