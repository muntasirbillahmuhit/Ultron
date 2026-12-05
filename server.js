import http from 'http';
import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';
import { Behavior, GoogleGenAI, Modality, ThinkingLevel, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env if present (Node >= 20.12). Existing environment variables win.
try { process.loadEnvFile?.(); } catch { /* no .env file */ }

const app = express();
const server = http.createServer(app);

const PORT = Number(process.env.PORT) || 3000;
const LIVE_MODEL = process.env.LIVE_MODEL || 'gemini-4-live';
const SEARCH_MODEL = process.env.SEARCH_MODEL || 'gemini-4-hydrogen';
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
  "connect-src 'self' wss: ws:",
  "object-src 'none'",
  "base-uri 'self'",
].join('; ');

app.use((req, res, next) => {
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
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

const MIC_WORKLET = `
class MicCapture extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) {
          this.port.postMessage(this.buf.slice(0));
          this.n = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('mic-capture', MicCapture);
`;
app.get('/mic-worklet.js', (_req, res) => {
  res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  return res.send(MIC_WORKLET);
});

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

// Per-client memories. Each browser gets a random clientId (kept in its localStorage), so
// memories survive reconnects/restarts but are never shared between different visitors.
const MEMORY_FILE = process.env.MEMORY_FILE || path.join(__dirname, 'data', 'memories.json');
const MAX_CLIENTS = 500;
const MAX_MEMORIES = 50;
const DEFAULT_MEMORIES = ['Prefers concise, direct replies in English'];
const CLIENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const memoryStore = new Map();
let persistTimer = null;

try {
  const raw = JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
  for (const [id, list] of Object.entries(raw)) {
    if (CLIENT_ID_RE.test(id) && Array.isArray(list)) {
      memoryStore.set(id, list.filter((m) => typeof m === 'string').slice(-MAX_MEMORIES));
    }
  }
} catch {
  // no saved memories yet
}

function persistMemories() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    try {
      fs.mkdirSync(path.dirname(MEMORY_FILE), { recursive: true });
      const tmp = `${MEMORY_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(memoryStore)), { mode: 0o600 });
      fs.renameSync(tmp, MEMORY_FILE);
    } catch (err) {
      console.error('Could not persist memories:', err?.message || err);
    }
  }, 500);
}

function getMemories(id) {
  let list = memoryStore.get(id);
  if (!list) {
    list = [...DEFAULT_MEMORIES];
    if (memoryStore.size >= MAX_CLIENTS) memoryStore.delete(memoryStore.keys().next().value);
  } else {
    memoryStore.delete(id); // refresh LRU position
  }
  memoryStore.set(id, list);
  return list;
}

function setMemories(id, list) {
  memoryStore.set(id, list.slice(-MAX_MEMORIES));
  persistMemories();
}

const LIVE_TOOLS = [
  {
    functionDeclarations: [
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
        behavior: Behavior.BLOCKING,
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
        behavior: Behavior.BLOCKING,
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
    'You have live tools for Saved Memories, Live Web Search, Timers, and Date/Time.',
    'SAFETY RULE: For sensitive destructive actions (delete_memory, end_live_session), you MUST ask the user for explicit confirmation first, wait for their confirmation, and only then execute with confirmed=true.',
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

// --- Connection guards: Origin check, per-IP connection cap, per-IP start rate limit ---
const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim().toLowerCase())
  .filter(Boolean);
const MAX_CONN_PER_IP = 4;
const MAX_STARTS_PER_MIN = 10;
const connCounts = new Map();
const resumeHandles = new Map(); // clientId -> { handle, at } (Gemini handles stay valid ~2h)
const RESUME_TTL_MS = 110 * 60 * 1000;
const startLog = new Map();

function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
  return xff || req.socket.remoteAddress || 'unknown';
}

function originAllowed(req) {
  const origin = String(req.headers.origin || '').toLowerCase();
  if (!origin) return true;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  try {
    const originUrl = new URL(origin);
    const originHost = originUrl.host;
    const originHostname = originUrl.hostname;

    const fwdHeader = String(req.headers['x-forwarded-host'] || '').toLowerCase();
    const fwdHosts = fwdHeader.split(',').map((h) => h.trim()).filter(Boolean);
    const reqHost = String(req.headers.host || '').toLowerCase().trim();

    const candidates = new Set([
      reqHost,
      reqHost.replace(/:\d+$/, ''),
      'localhost',
      '127.0.0.1',
      ...fwdHosts,
      ...fwdHosts.map((h) => h.replace(/:\d+$/, '')),
    ]);

    return candidates.has(originHost) || candidates.has(originHostname);
  } catch {
    return false;
  }
}

function startAllowed(ip) {
  const now = Date.now();
  const recent = (startLog.get(ip) || []).filter((t) => now - t < 60000);
  if (recent.length >= MAX_STARTS_PER_MIN) {
    startLog.set(ip, recent);
    return false;
  }
  recent.push(now);
  startLog.set(ip, recent);
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, list] of startLog) {
    const recent = list.filter((t) => now - t < 60000);
    if (recent.length) startLog.set(ip, recent);
    else startLog.delete(ip);
  }
}, 60000).unref();

const wss = new WebSocketServer({
  server,
  path: '/live',
  maxPayload: 512 * 1024,
  verifyClient: (info, done) => {
    if (originAllowed(info.req)) return done(true);
    return done(false, 403, 'Forbidden origin');
  },
});

wss.on('connection', (clientWs, req) => {
  const ip = clientIp(req);
  const open = (connCounts.get(ip) || 0) + 1;
  connCounts.set(ip, open);
  let counted = true;
  const release = () => {
    if (!counted) return;
    counted = false;
    const n = (connCounts.get(ip) || 1) - 1;
    if (n <= 0) connCounts.delete(ip);
    else connCounts.set(ip, n);
  };
  clientWs.on('close', release);
  clientWs.on('error', release);
  if (open > MAX_CONN_PER_IP) {
    try {
      clientWs.send(JSON.stringify({ type: 'error', code: 'RATE_LIMITED', fatal: true, message: 'Too many open connections from your network. Close other ULTRON tabs and try again.' }));
    } catch {}
    clientWs.close(1013, 'Too many connections');
    return;
  }

  let clientId = null;
  let transcriptSeq = 0;
  let audioWindowStart = 0;
  let audioWindowCount = 0;
  const assistantState = {
    get memories() { return getMemories(clientId); },
    set memories(list) { setMemories(clientId, list); },
  };

  let liveSession = null;
  let closed = false;
  let connecting = false;
  let queuedStart = null;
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
      if (name === 'get_memories') {
        const lines = assistantState.memories.length ? assistantState.memories : ['No saved memories yet.'];
        sendToClient({ type: 'card', card: { title: 'Saved Memories', lines } });
        result = { memories: assistantState.memories };
      } else if (name === 'save_memory') {
        const fact = String(args.fact || '').trim().slice(0, 160);
        if (!fact) {
          result = { error: 'Memory text is required.' };
        } else {
          assistantState.memories = [...assistantState.memories, fact];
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
      } else if (name === 'delete_memory' || name === 'end_live_session') {
        const confId = typeof args.confirmation_id === 'string' ? args.confirmation_id : '';
        const pendingMatch =
          (confId && pendingConfirmations.get(confId)) ||
          [...pendingConfirmations.values()].find((p) => p.toolName === name);

        if (args.confirmed === true && pendingMatch) {
          // The model alone cannot approve: the user must have spoken since the request was
          // raised (or tapped Confirm on screen, which is handled in confirm_action below).
          const userSpoke = transcriptSeq - pendingMatch.seq >= 1 && Date.now() - pendingMatch.at >= 1500;
          if (userSpoke) {
            pendingConfirmations.delete(pendingMatch.id);
            sendToClient({ type: 'confirm_resolved', id: pendingMatch.id, approved: true });
            result = executeSensitiveAction(name, pendingMatch.args);
          } else {
            result = {
              status: 'awaiting_user_confirmation',
              confirmation_id: pendingMatch.id,
              instruction:
                'The user has not confirmed yet. Ask them to say yes aloud or tap Confirm on screen, and wait for their answer before calling this tool again.',
            };
          }
        } else {
          if (name === 'delete_memory') {
            const q = String(args?.query || '').trim();
            if (!q || (q.toLowerCase() !== 'all' && q.length < 2)) {
              result = { error: 'Deletion query must be at least 2 characters or explicit "ALL".' };
              throw new Error(result.error);
            }
          }
          const newId = crypto.randomBytes(6).toString('hex');
          const summary = describeSensitiveAction(name, args);
          for (const [pid, p] of pendingConfirmations) {
            if (Date.now() - p.at > 300000) pendingConfirmations.delete(pid);
          }
          pendingConfirmations.set(newId, { id: newId, toolName: name, args, summary, seq: transcriptSeq, at: Date.now() });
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

  const startLiveSession = async ({ voice, context, resume = false, retried = false }) => {
    if (closed) return;
    if (connecting) {
      queuedStart = { voice, context, resume };
      return;
    }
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
    const saved = resume ? resumeHandles.get(clientId) : null;
    const resumeHandle = saved && Date.now() - saved.at < RESUME_TTL_MS ? saved.handle : null;
    if (!resume) resumeHandles.delete(clientId);
    // A resumed session already holds the conversation, so only inject history for fresh sessions.
    const systemInstruction = buildSystemInstruction(resumeHandle ? null : context);
    let retryFresh = false;
    const early = [];

    try {
      let currentSession = null;
      const handleLiveMessage = (message) => {
        if (closed || liveSession !== currentSession) return;

        const content = message?.serverContent;
        if (content?.inputTranscription?.text) {
          transcriptSeq++;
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
        if (message?.sessionResumptionUpdate?.resumable && message.sessionResumptionUpdate.newHandle) {
          resumeHandles.set(clientId, { handle: message.sessionResumptionUpdate.newHandle, at: Date.now() });
        }
      };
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
          contextWindowCompression: { slidingWindow: {} },
          sessionResumption: resumeHandle ? { handle: resumeHandle } : {},
        },
        callbacks: {
          onopen: () => {},
          onmessage: (message) => {
            if (!currentSession) {
              early.push(message); // arrived before connect() resolved; replayed below
              return;
            }
            handleLiveMessage(message);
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
      for (const m of early.splice(0)) handleLiveMessage(m);
    } catch (err) {
      if (resumeHandle && !retried) {
        // Stale/invalid resumption handle: drop it and start a fresh session instead.
        resumeHandles.delete(clientId);
        retryFresh = true;
      } else {
        console.error('Failed to connect Gemini Live:', err?.status || '', err?.message || err);
        const classified = classifyGeminiError(err);
        sendToClient({
          type: 'error',
          code: classified.fatal ? classified.code : 'CONNECT_FAILED',
          fatal: classified.fatal,
          message: classified.message || 'Could not establish Gemini Live voice session.',
        });
      }
    } finally {
      connecting = false;
    }
    if (retryFresh) return startLiveSession({ voice, context, resume: false, retried: true });
    if (queuedStart) {
      const q = queuedStart;
      queuedStart = null;
      return startLiveSession(q);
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
      if (!startAllowed(ip)) {
        sendToClient({ type: 'error', code: 'RATE_LIMITED', fatal: true, message: 'Too many session starts. Please wait a minute and try again.' });
        return;
      }
      clientId = typeof msg.clientId === 'string' && CLIENT_ID_RE.test(msg.clientId)
        ? msg.clientId
        : crypto.randomUUID();
      startLiveSession({
        voice: msg.voice,
        context: msg.context,
        resume: msg.resume === true,
      });
      return;
    }

    if (msg.type === 'audio' && typeof msg.audio === 'string' && msg.audio.length > 0 && liveSession) {
      const nowMs = Date.now();
      if (nowMs - audioWindowStart > 1000) { audioWindowStart = nowMs; audioWindowCount = 0; }
      if (++audioWindowCount > 60) return;
      try {
        liveSession.sendRealtimeInput({
          audio: { data: msg.audio, mimeType: 'audio/pcm;rate=16000' },
        });
      } catch (err) {
        console.error('sendRealtimeInput error:', err?.message || err);
      }
      return;
    }

    if (msg.type === 'confirm_action' && typeof msg.id === 'string' && clientId) {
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
      if (clientId && msg.final === true) resumeHandles.delete(clientId); // only a real hang-up forgets the session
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
