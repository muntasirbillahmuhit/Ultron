import http from 'http';
import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';
import { GoogleGenAI, Modality, ThinkingLevel, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const server = http.createServer(app);

const PORT = Number(process.env.PORT) || 3000;
const LIVE_MODEL = 'gemini-3.8-live';
const SEARCH_MODEL = 'gemini-4-hydrogen';
const GEMINI_HTTP_TIMEOUT_MS = 25000;
const ALLOWED_VOICES = new Set(['Zephyr', 'Puck', 'Charon', 'Kore', 'Fenrir']);

app.set('trust proxy', 1);
app.disable('x-powered-by');

let aiClient = null;
let liveAiClient = null;
let cachedApiKey = '';
function getAi() {
  const rawKey = typeof process.env.GEMINI_API_KEY === 'string' ? process.env.GEMINI_API_KEY.trim() : '';
  const apiKey = rawKey.replace(/^['"]|['"]$/g, '');
  if (!apiKey) {
    aiClient = null;
    liveAiClient = null;
    cachedApiKey = '';
    return null;
  }
  if (!aiClient || cachedApiKey !== apiKey) {
    cachedApiKey = apiKey;
    aiClient = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        timeout: GEMINI_HTTP_TIMEOUT_MS,
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
    liveAiClient = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return aiClient;
}

function getLiveAi() {
  getAi();
  return liveAiClient;
}

function classifyGeminiError(err, closeCode = 0) {
  const rawMsg = typeof err === 'string' ? err : String(err?.message || err || '');
  const status = Number(err?.status || err?.code || closeCode || 0);
  const lower = rawMsg.toLowerCase();

  if (
    status === 400 && (lower.includes('api_key_invalid') || lower.includes('api key')) ||
    closeCode === 1007 ||
    lower.includes('api key not valid') ||
    lower.includes('api_key_invalid')
  ) {
    return {
      fatal: true,
      code: 'FATAL_API_ERROR',
      message: 'Invalid Gemini API key. Check GEMINI_API_KEY in Settings > Secrets.',
    };
  }
  if (status === 403 || lower.includes('permission_denied') || lower.includes('permission denied')) {
    return {
      fatal: true,
      code: 'FATAL_API_ERROR',
      message: 'Gemini API permission denied. Check your API key permissions in Settings > Secrets.',
    };
  }
  if (status === 429 || lower.includes('resource_exhausted') || lower.includes('quota')) {
    return {
      fatal: true,
      code: 'FATAL_API_ERROR',
      message: 'Gemini API quota exceeded. Check your plan or billing in Settings > Secrets.',
    };
  }
  if (
    status === 404 ||
    closeCode === 1008 ||
    lower.includes('not_found') ||
    lower.includes('is not found') ||
    lower.includes('not supported')
  ) {
    return {
      fatal: true,
      code: 'FATAL_API_ERROR',
      message: rawMsg || 'Requested Gemini Live model or API version is unavailable for this key.',
    };
  }
  return {
    fatal: false,
    code: 'LIVE_ERROR',
    message: rawMsg || 'Live voice connection encountered an error.',
  };
}

const htmlPath = path.join(__dirname, 'ULTRON.html');
const htmlRaw = fs.readFileSync(htmlPath);
const htmlBr = zlib.brotliCompressSync(htmlRaw, {
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 },
});
const htmlGz = zlib.gzipSync(htmlRaw, { level: 6 });
const htmlEtag = `"${crypto.createHash('sha1').update(htmlRaw).digest('hex')}"`;

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "media-src 'self' data: blob:",
  "connect-src 'self' ws: wss:",
  "object-src 'none'",
  "base-uri 'self'",
].join('; ');

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader('Content-Security-Policy', CSP_HEADER);
  next();
});

function sendUltron(req, res) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Vary', 'Accept-Encoding');
  res.setHeader('ETag', htmlEtag);

  if (req.headers['if-none-match'] === htmlEtag) {
    return res.status(304).end();
  }

  const ae = String(req.headers['accept-encoding'] || '');
  if (ae.includes('br')) {
    res.setHeader('Content-Encoding', 'br');
    res.setHeader('Content-Length', htmlBr.length);
    return res.send(htmlBr);
  }
  if (ae.includes('gzip')) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', htmlGz.length);
    return res.send(htmlGz);
  }

  res.setHeader('Content-Length', htmlRaw.length);
  return res.send(htmlRaw);
}

app.use(express.json({ limit: '64kb' }));

app.get('/api/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return res.json({
    ok: true,
    geminiConfigured: Boolean(getAi()),
    liveModel: LIVE_MODEL,
  });
});

app.get(['/', '/index.html', '/ULTRON.html'], sendUltron);

app.get('/favicon.ico', (_req, res) => {
  return res.status(204).end();
});

app.all('/api/*', (_req, res) => {
  return res.status(404).json({ error: 'API endpoint not found.' });
});

app.use((_req, res) => {
  return res.status(404).type('text/plain').send('Not Found');
});

app.use((err, _req, res, _next) => {
  console.error('Unhandled server error:', err?.message || 'UNKNOWN');
  if (!res.headersSent) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// Shared assistant state (YouTube, Calendar, Memories) preserved across Live reconnects
const assistantState = {
  youtube: {
    channel: 'GoalpostDiary',
    subscribers: '48.2K',
    subscriberDelta: '+1,240',
    views28d: '612K',
    topVideo: 'Derby Day (142K views)',
    latestComment: 'Best analysis on the channel!',
  },
  calendar: [
    { id: '1', time: '10:00', title: 'Script review' },
    { id: '2', time: '14:30', title: 'Sponsor call' },
    { id: '3', time: '21:00', title: 'Edit match recap' },
  ],
  memories: [
    'Runs a football channel, uploads Fri and Sun',
    'Prefers concise, direct replies in English',
    'Thumbnails: dark with red accent',
  ],
};

const LIVE_TOOLS = [
  {
    functionDeclarations: [
      {
        name: 'get_youtube_stats',
        description: 'Get the user YouTube channel (GoalpostDiary) analytics, subscribers, views, top video, and latest comment.',
      },
      {
        name: 'get_calendar',
        description: 'Get today calendar schedule and meetings.',
      },
      {
        name: 'add_calendar_event',
        description: 'Add a new event or meeting to today calendar schedule.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            time: { type: Type.STRING, description: 'Time in HH:MM format, e.g. 16:00' },
            title: { type: Type.STRING, description: 'Short event title' },
          },
          required: ['time', 'title'],
        },
      },
      {
        name: 'delete_calendar_event',
        description:
          'SENSITIVE: Delete a calendar event. Must be called without confirmed=true first to request explicit user confirmation; only pass confirmed=true after user explicitly approves.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            query: { type: Type.STRING, description: 'Event title, time, or ID to delete, or ALL to clear' },
            confirmed: { type: Type.BOOLEAN, description: 'Must be true only after user confirms' },
            confirmation_id: { type: Type.STRING, description: 'Pending confirmation ID if provided' },
          },
          required: ['query'],
        },
      },
      {
        name: 'get_memories',
        description: 'Read all saved personal memories about the user.',
      },
      {
        name: 'save_memory',
        description: 'Save a new personal fact or preference into ULTRON memory.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            fact: { type: Type.STRING, description: 'Concise fact to remember' },
          },
          required: ['fact'],
        },
      },
      {
        name: 'delete_memory',
        description:
          'SENSITIVE: Delete a saved memory or clear all memories. Must be called without confirmed=true first to request explicit user confirmation; only pass confirmed=true after user explicitly approves.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            query: { type: Type.STRING, description: 'Keyword matching the memory to remove, or ALL to clear all' },
            confirmed: { type: Type.BOOLEAN, description: 'Must be true only after user confirms' },
            confirmation_id: { type: Type.STRING, description: 'Pending confirmation ID if provided' },
          },
          required: ['query'],
        },
      },
      {
        name: 'search_web',
        description: 'Search the live web using Google Search for current facts, news, weather, scores, prices, or general knowledge.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            query: { type: Type.STRING, description: 'Search query' },
          },
          required: ['query'],
        },
      },
      {
        name: 'manage_timer',
        description: 'Set a countdown timer in seconds or cancel the active timer.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            action: { type: Type.STRING, description: 'set or cancel' },
            seconds: { type: Type.NUMBER, description: 'Duration in seconds when action is set' },
          },
          required: ['action'],
        },
      },
      {
        name: 'get_current_datetime',
        description: 'Get the current date and time.',
      },
      {
        name: 'end_live_session',
        description:
          'SENSITIVE: End and disconnect the live voice session when user asks to hang up or end call. Request confirmation first unless confirmed=true after user confirms.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            confirmed: { type: Type.BOOLEAN, description: 'True only after explicit confirmation' },
            confirmation_id: { type: Type.STRING, description: 'Pending confirmation ID if provided' },
          },
        },
      },
    ],
  },
];

async function runWebSearch(ai, query) {
  const cleanQuery = String(query || '').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 400);
  if (!cleanQuery) {
    return { error: 'Empty search query.' };
  }
  try {
    const response = await ai.models.generateContent({
      model: SEARCH_MODEL,
      contents: `Current date: ${new Date().toISOString().slice(0, 10)}. Query: ${cleanQuery}`,
      config: {
        systemInstruction:
          'Use Google Search to gather accurate, up-to-date facts. Return 2 to 4 concise plain-text lines without markdown formatting.',
        tools: [{ googleSearch: {} }],
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      },
    });
    const rawText = String(response?.text || '').trim();
    const lines = rawText
      .split(/\r?\n+/)
      .map((l) => l.replace(/^\s*(?:[*•\-]+|\d+[.)])\s+/, '').replace(/[*_`#]+/g, '').trim())
      .filter(Boolean)
      .slice(0, 5);

    const chunks = response?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
    const seen = new Set();
    const sources = [];
    for (const ch of chunks) {
      const uri = ch?.web?.uri;
      if (!uri || sources.length >= 5) continue;
      try {
        const u = new URL(uri);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
        if (seen.has(u.href)) continue;
        seen.add(u.href);
        sources.push({
          uri: u.href,
          title: typeof ch?.web?.title === 'string' && ch.web.title.trim() ? ch.web.title.trim().slice(0, 100) : u.hostname,
        });
      } catch {
        // ignore invalid url
      }
    }
    return { summary: lines.join(' '), lines, sources };
  } catch (err) {
    console.error('search_web tool error:', err?.status || err?.code || err?.message);
    const classified = classifyGeminiError(err);
    return { error: classified.fatal ? classified.message : 'Live web search is temporarily unavailable.' };
  }
}

function buildSystemInstruction(priorContext) {
  let base = [
    'You are ULTRON, a real-time English voice companion.',
    'Always understand and respond naturally in clear, fluent English.',
    'Speak naturally, crisply, and concisely like a real-time human-grade AI companion — never like a robotic text chatbot.',
    'Do NOT use markdown, bullet lists, asterisks, or emojis in your speech.',
    'You have live tools for YouTube stats (GoalpostDiary), Calendar schedule, Saved Memories, Live Web Search, Timers, and Date/Time.',
    'SAFETY RULE: For sensitive destructive actions (delete_calendar_event, delete_memory, end_live_session), you MUST ask the user for explicit confirmation first, wait for their confirmation, and only then execute with confirmed=true.',
    `Current date: ${new Date().toISOString().slice(0, 10)}.`,
  ].join(' ');

  if (Array.isArray(priorContext) && priorContext.length) {
    const recent = priorContext
      .slice(-8)
      .map((t) => `${t.role === 'user' ? 'User' : 'ULTRON'}: ${String(t.text || '').slice(0, 200)}`)
      .join('\n');
    base += `\n\nRecent conversation context before reconnect (continue seamlessly without repeating greetings):\n${recent}`;
  }
  return base;
}

const wss = new WebSocketServer({ server, path: '/live', maxPayload: 512 * 1024 });

wss.on('connection', (clientWs) => {
  let liveSession = null;
  let closed = false;
  let connecting = false;
  const pendingConfirmations = new Map();

  const sendToClient = (payload) => {
    if (closed || clientWs.readyState !== 1) return;
    try {
      clientWs.send(JSON.stringify(payload));
    } catch {
      // ignore send errors on closing socket
    }
  };

  const closeLiveSession = () => {
    const s = liveSession;
    liveSession = null;
    if (s) {
      try {
        s.close();
      } catch {
        // ignore close error
      }
    }
  };

  const executeSensitiveAction = (toolName, args) => {
    if (toolName === 'delete_calendar_event') {
      const q = String(args?.query || '').trim().toLowerCase();
      if (!q || (q !== 'all' && q.length < 2)) {
        return { error: 'Provide at least 2 characters or "ALL" to delete calendar events.' };
      }
      if (q === 'all') {
        const count = assistantState.calendar.length;
        assistantState.calendar = [];
        sendToClient({
          type: 'card',
          card: { title: 'Schedule', lines: ['Calendar cleared.'] },
        });
        return { ok: true, message: `Cleared ${count} calendar event(s).` };
      }
      const before = assistantState.calendar.length;
      assistantState.calendar = assistantState.calendar.filter(
        (ev) => !ev.title.toLowerCase().includes(q) && ev.time.toLowerCase() !== q && ev.id !== q,
      );
      const removed = before - assistantState.calendar.length;
      sendToClient({
        type: 'card',
        card: {
          title: 'Schedule',
          lines: assistantState.calendar.length
            ? assistantState.calendar.map((e) => `${e.time} ${e.title}`)
            : ['No events remaining today.'],
        },
      });
      return { ok: removed > 0, removed, remaining: assistantState.calendar };
    }

    if (toolName === 'delete_memory') {
      const q = String(args?.query || '').trim().toLowerCase();
      if (!q || (q !== 'all' && q.length < 2)) {
        return { error: 'Provide at least 2 characters or "ALL" to delete memories.' };
      }
      if (q === 'all') {
        const count = assistantState.memories.length;
        assistantState.memories = [];
        sendToClient({
          type: 'card',
          card: { title: 'Saved Memories', lines: ['All memories cleared.'] },
        });
        return { ok: true, message: `Cleared ${count} memories.` };
      }
      const before = assistantState.memories.length;
      assistantState.memories = assistantState.memories.filter((m) => !m.toLowerCase().includes(q));
      const removed = before - assistantState.memories.length;
      sendToClient({
        type: 'card',
        card: {
          title: 'Saved Memories',
          lines: assistantState.memories.length ? assistantState.memories : ['No saved memories.'],
        },
      });
      return { ok: removed > 0, removed, memories: assistantState.memories };
    }

    if (toolName === 'end_live_session') {
      setTimeout(() => {
        sendToClient({ type: 'session_ended', reason: 'Ended by user request.' });
        closeLiveSession();
      }, 900);
      return { ok: true, message: 'Session ending now.' };
    }

    return { error: 'Unknown sensitive action.' };
  };

  const describeSensitiveAction = (toolName, args) => {
    if (toolName === 'delete_calendar_event') {
      return `Delete calendar event matching "${String(args?.query || 'item')}"?`;
    }
    if (toolName === 'delete_memory') {
      return `Delete saved memory matching "${String(args?.query || 'item')}"?`;
    }
    if (toolName === 'end_live_session') {
      return 'End the active ULTRON Live Voice session?';
    }
    return `Confirm ${toolName}?`;
  };

  const handleToolCall = async (ai, session, call) => {
    const name = call?.name;
    const args = call?.args || {};
    let result = {};
    sendToClient({ type: 'state', state: 'thinking', tool: name });

    try {
      if (name === 'get_youtube_stats') {
        const yt = assistantState.youtube;
        const lines = [
          `${yt.subscribers} subscribers (${yt.subscriberDelta})`,
          `${yt.views28d} views in 28 days`,
          `Top video: ${yt.topVideo}`,
          `Latest comment: "${yt.latestComment}"`,
        ];
        sendToClient({ type: 'card', card: { title: `YouTube · ${yt.channel}`, lines } });
        result = yt;
      } else if (name === 'get_calendar') {
        const lines = assistantState.calendar.length
          ? assistantState.calendar.map((e) => `${e.time} ${e.title}`)
          : ['No events scheduled today.'];
        sendToClient({ type: 'card', card: { title: "Today's Schedule", lines } });
        result = { events: assistantState.calendar };
      } else if (name === 'add_calendar_event') {
        const time = String(args.time || '').trim().slice(0, 16) || 'TBD';
        const title = String(args.title || '').trim().slice(0, 80);
        if (!title) {
          result = { error: 'Event title is required.' };
        } else {
          const item = { id: String(Date.now()), time, title };
          assistantState.calendar.push(item);
          sendToClient({
            type: 'card',
            card: {
              title: "Today's Schedule",
              lines: assistantState.calendar.map((e) => `${e.time} ${e.title}`),
            },
          });
          result = { added: item, events: assistantState.calendar };
        }
      } else if (name === 'get_memories') {
        const lines = assistantState.memories.length ? assistantState.memories : ['No saved memories yet.'];
        sendToClient({ type: 'card', card: { title: 'Saved Memories', lines } });
        result = { memories: assistantState.memories };
      } else if (name === 'save_memory') {
        const fact = String(args.fact || '').trim().slice(0, 160);
        if (!fact) {
          result = { error: 'Memory text is required.' };
        } else {
          assistantState.memories.push(fact);
          sendToClient({
            type: 'card',
            card: { title: 'Saved Memories', lines: assistantState.memories },
          });
          result = { saved: fact, memories: assistantState.memories };
        }
      } else if (name === 'search_web') {
        sendToClient({ type: 'state', state: 'thinking' });
        const searchRes = await runWebSearch(ai, args.query);
        if (!searchRes.error) {
          sendToClient({
            type: 'card',
            card: {
              title: `Web · ${String(args.query || '').slice(0, 48)}`,
              lines: searchRes.lines,
              sources: searchRes.sources,
            },
          });
        }
        result = searchRes;
      } else if (name === 'manage_timer') {
        const action = String(args.action || '').toLowerCase() === 'cancel' ? 'cancel' : 'set';
        const seconds = Math.max(1, Math.min(86400, Math.round(Number(args.seconds || 0))));
        if (action === 'cancel') {
          sendToClient({ type: 'timer', action: 'cancel' });
          result = { ok: true, status: 'cancelled' };
        } else if (!Number.isFinite(seconds) || seconds <= 0) {
          result = { error: 'Please specify a positive duration in seconds.' };
        } else {
          sendToClient({ type: 'timer', action: 'set', seconds });
          result = { ok: true, status: 'running', seconds };
        }
      } else if (name === 'get_current_datetime') {
        const now = new Date();
        result = {
          iso: now.toISOString(),
          readable: now.toLocaleString('en-US', { dateStyle: 'full', timeStyle: 'short' }),
        };
      } else if (name === 'delete_calendar_event' || name === 'delete_memory' || name === 'end_live_session') {
        const confId = typeof args.confirmation_id === 'string' ? args.confirmation_id : '';
        const pendingMatch =
          (confId && pendingConfirmations.get(confId)) ||
          [...pendingConfirmations.values()].find((p) => p.toolName === name);

        if (args.confirmed === true && pendingMatch) {
          pendingConfirmations.delete(pendingMatch.id);
          sendToClient({ type: 'confirm_resolved', id: pendingMatch.id, approved: true });
          result = executeSensitiveAction(name, pendingMatch.args);
        } else {
          if ((name === 'delete_calendar_event' || name === 'delete_memory')) {
            const q = String(args?.query || '').trim();
            if (!q || (q.toLowerCase() !== 'all' && q.length < 2)) {
              result = { error: 'Deletion query must be at least 2 characters or explicit "ALL".' };
              throw new Error(result.error);
            }
          }
          const newId = crypto.randomBytes(6).toString('hex');
          const summary = describeSensitiveAction(name, args);
          pendingConfirmations.set(newId, { id: newId, toolName: name, args, summary });
          sendToClient({ type: 'confirm_request', id: newId, action: name, summary });
          result = {
            status: 'confirmation_required',
            confirmation_id: newId,
            instruction:
              'Confirmation required. Ask the user to confirm this action clearly (or tap Confirm on screen), and only call this tool again with confirmed=true and this confirmation_id once they agree.',
          };
        }
      } else {
        result = { error: `Unknown tool: ${name}` };
      }
    } catch (err) {
      result = { error: err?.message || 'Tool execution failed.' };
    }

    if (liveSession === session && !closed) {
      try {
        session.sendToolResponse({
          functionResponses: [
            {
              id: call.id,
              name: call.name,
              response: result,
            },
          ],
        });
      } catch (err) {
        console.error('sendToolResponse failed:', err?.message || err);
      }
    }
  };

  const startLiveSession = async ({ voice, context }) => {
    if (connecting || closed) return;
    const ai = getAi();
    const liveAi = getLiveAi();
    if (!ai || !liveAi) {
      sendToClient({
        type: 'error',
        code: 'NO_API_KEY',
        message: 'Server GEMINI_API_KEY is not configured. Please add it in Settings > Secrets.',
      });
      return;
    }

    connecting = true;
    closeLiveSession();
    pendingConfirmations.clear();
    sendToClient({ type: 'status', status: 'connecting' });

    const voiceName = ALLOWED_VOICES.has(voice) ? voice : 'Zephyr';
    const systemInstruction = buildSystemInstruction(context);

    try {
      let currentSession = null;
      currentSession = await liveAi.live.connect({
        model: LIVE_MODEL,
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName },
            },
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          tools: LIVE_TOOLS,
          systemInstruction,
        },
        callbacks: {
          onopen: () => {},
          onmessage: (message) => {
            if (closed || liveSession !== currentSession) return;

            const content = message?.serverContent;
            if (content?.inputTranscription?.text) {
              sendToClient({ type: 'input_transcript', text: content.inputTranscription.text });
            }
            if (content?.outputTranscription?.text) {
              sendToClient({ type: 'output_transcript', text: content.outputTranscription.text });
            }
            if (content?.interrupted) {
              sendToClient({ type: 'interrupted' });
            }
            for (const part of content?.modelTurn?.parts ?? []) {
              if (part?.inlineData?.data) {
                sendToClient({ type: 'audio', audio: part.inlineData.data });
              }
            }
            if (content?.turnComplete) {
              sendToClient({ type: 'turn_complete' });
            }
            if (message?.toolCall?.functionCalls?.length) {
              for (const call of message.toolCall.functionCalls) {
                handleToolCall(ai, currentSession, call);
              }
            }
            if (message?.goAway) {
              sendToClient({
                type: 'expiring',
                timeLeft: message.goAway?.timeLeft || null,
              });
            }
          },
          onerror: (err) => {
            console.error('Gemini Live error:', err?.message || err);
            const classified = classifyGeminiError(err);
            sendToClient({
              type: 'error',
              code: classified.code,
              fatal: classified.fatal,
              message: classified.message,
            });
          },
          onclose: (ev) => {
            if (liveSession === currentSession) {
              liveSession = null;
              const code = Number(ev?.code || 1000);
              const reason = String(ev?.reason || '');
              const classified = classifyGeminiError(reason, code);
              sendToClient({
                type: 'live_closed',
                code,
                fatal: classified.fatal,
                reason: classified.fatal ? classified.message : reason,
              });
            }
          },
        },
      });

      if (closed) {
        try {
          currentSession.close();
        } catch {
          // ignore
        }
        return;
      }
      liveSession = currentSession;
      sendToClient({ type: 'status', status: 'ready', model: LIVE_MODEL, voice: voiceName });
    } catch (err) {
      console.error('Failed to connect Gemini Live:', err?.status || '', err?.message || err);
      const classified = classifyGeminiError(err);
      sendToClient({
        type: 'error',
        code: classified.fatal ? classified.code : 'CONNECT_FAILED',
        fatal: classified.fatal,
        message: classified.message || 'Could not establish Gemini Live voice session.',
      });
    } finally {
      connecting = false;
    }
  };

  clientWs.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ping') {
      sendToClient({ type: 'pong' });
      return;
    }

    if (msg.type === 'start') {
      startLiveSession({
        voice: msg.voice,
        context: msg.context,
      });
      return;
    }

    if (msg.type === 'audio' && typeof msg.audio === 'string' && msg.audio.length > 0 && liveSession) {
      try {
        liveSession.sendRealtimeInput({
          audio: { data: msg.audio, mimeType: 'audio/pcm;rate=16000' },
        });
      } catch (err) {
        console.error('sendRealtimeInput error:', err?.message || err);
      }
      return;
    }

    if (msg.type === 'confirm_action' && typeof msg.id === 'string') {
      const pending = pendingConfirmations.get(msg.id);
      if (!pending) return;
      pendingConfirmations.delete(msg.id);
      const approved = Boolean(msg.approved);
      sendToClient({ type: 'confirm_resolved', id: msg.id, approved });
      if (approved) {
        const outcome = executeSensitiveAction(pending.toolName, pending.args);
        if (liveSession && pending.toolName !== 'end_live_session') {
          try {
            liveSession.sendRealtimeInput({
              text: `[System: User approved ${pending.toolName} via on-screen button. Result: ${JSON.stringify(outcome)}. Acknowledge briefly in voice.]`,
            });
          } catch {
            // ignore
          }
        }
      } else if (liveSession) {
        try {
          liveSession.sendRealtimeInput({
            text: `[System: User cancelled ${pending.toolName} via on-screen button. Acknowledge briefly.]`,
          });
        } catch {
          // ignore
        }
      }
      return;
    }

    if (msg.type === 'stop') {
      pendingConfirmations.clear();
      closeLiveSession();
      sendToClient({ type: 'status', status: 'idle' });
    }
  });

  clientWs.on('close', () => {
    closed = true;
    pendingConfirmations.clear();
    closeLiveSession();
  });

  clientWs.on('error', () => {
    closed = true;
    pendingConfirmations.clear();
    closeLiveSession();
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`ULTRON Live listening on http://0.0.0.0:${PORT}`);
});
