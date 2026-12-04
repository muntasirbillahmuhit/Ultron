import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const MAX_QUERY_LENGTH = 600;
const GEMINI_TIMEOUT_MS = 22000;
const GEMINI_HTTP_TIMEOUT_MS = 8500;
const RATE_LIMIT_WINDOW_MS = 60000;
const RATE_LIMIT_MAX_REQUESTS = 12;
const MAX_RATE_ENTRIES = 10000;

app.set('trust proxy', 1);
app.disable('x-powered-by');

let aiClient = null;
let cachedApiKey = '';
function getAi() {
  const apiKey = typeof process.env.GEMINI_API_KEY === 'string' ? process.env.GEMINI_API_KEY.trim() : '';
  if (!apiKey) {
    aiClient = null;
    cachedApiKey = '';
    return null;
  }
  if (!aiClient || cachedApiKey !== apiKey) {
    cachedApiKey = apiKey;
    aiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        timeout: GEMINI_HTTP_TIMEOUT_MS,
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return aiClient;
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
  "connect-src 'self'",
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

const rateBuckets = new Map();
function pruneRateBuckets(now) {
  for (const [key, timestamps] of rateBuckets.entries()) {
    const active = timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    if (active.length) {
      rateBuckets.set(key, active);
    } else {
      rateBuckets.delete(key);
    }
  }
}

function webRateLimit(req, res, next) {
  const now = Date.now();
  if (rateBuckets.size > MAX_RATE_ENTRIES) {
    pruneRateBuckets(now);
  }
  const clientIp = String(req.ip || req.socket?.remoteAddress || 'unknown');
  const existing = rateBuckets.get(clientIp) || [];
  const recent = existing.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  const lang = req.body?.lang === 'bn' ? 'bn' : 'en';

  res.setHeader('X-RateLimit-Limit', String(RATE_LIMIT_MAX_REQUESTS));

  if (recent.length >= RATE_LIMIT_MAX_REQUESTS) {
    const oldest = recent[0];
    const retryAfterSec = Math.max(1, Math.ceil((RATE_LIMIT_WINDOW_MS - (now - oldest)) / 1000));
    res.setHeader('X-RateLimit-Remaining', '0');
    res.setHeader('Retry-After', String(retryAfterSec));
    rateBuckets.set(clientIp, recent);
    return res.status(429).json({
      error:
        lang === 'bn'
          ? 'অনেক বেশি অনুরোধ পাঠানো হয়েছে। কিছুক্ষণ পর আবার চেষ্টা করুন।'
          : 'Too many requests. Please wait a moment and try again.',
    });
  }

  recent.push(now);
  rateBuckets.set(clientIp, recent);
  res.setHeader('X-RateLimit-Remaining', String(RATE_LIMIT_MAX_REQUESTS - recent.length));
  return next();
}

function isSafePublicHttpUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.local') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function withTimeout(promise, ms) {
  let timerId = null;
  const timeoutPromise = new Promise((_resolve, reject) => {
    timerId = setTimeout(() => {
      const timeoutErr = new Error('Upstream request timed out');
      timeoutErr.code = 'UPSTREAM_TIMEOUT';
      reject(timeoutErr);
    }, ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timerId) clearTimeout(timerId);
  });
}

function mapGeminiError(err, lang) {
  const status = Number(err?.status || err?.code || 0);
  const rawMessage = String(err?.message || '');

  if (err?.code === 'UPSTREAM_TIMEOUT' || err?.name === 'AbortError') {
    return {
      status: 504,
      error:
        lang === 'bn'
          ? 'তথ্য আনতে সময় বেশি লেগেছে। অনুগ্রহ করে আবার চেষ্টা করুন।'
          : 'The web request timed out. Please try again.',
    };
  }

  if (status === 429 || /RESOURCE_EXHAUSTED/i.test(rawMessage)) {
    return {
      status: 429,
      error:
        lang === 'bn'
          ? 'এই মুহূর্তে অনুরোধের সীমা পূর্ণ হয়েছে। কিছুক্ষণ পর আবার চেষ্টা করুন।'
          : 'Request quota reached. Please wait a moment and try again.',
    };
  }

  if (
    status === 401 ||
    status === 403 ||
    (status === 400 && /API_KEY_INVALID|API key not valid/i.test(rawMessage)) ||
    /PERMISSION_DENIED|API_KEY_INVALID|API key/i.test(rawMessage)
  ) {
    return {
      status: 503,
      error:
        lang === 'bn'
          ? 'সার্ভারের GEMINI_API_KEY সঠিক নয় বা অনুমোদিত নয়। Settings > Secrets পরীক্ষা করুন।'
          : 'Server GEMINI_API_KEY is invalid or unauthorized. Please verify it in Settings > Secrets.',
    };
  }

  if (status === 503 || /UNAVAILABLE/i.test(rawMessage)) {
    return {
      status: 503,
      error:
        lang === 'bn'
          ? 'এআই সার্ভিস এই মুহূর্তে খুব ব্যস্ত। কয়েক সেকেন্ড পর আবার চেষ্টা করুন।'
          : 'The AI service is temporarily busy. Please try again in a moment.',
    };
  }

  return {
    status: 502,
    error:
      lang === 'bn'
        ? 'এই মুহূর্তে ওয়েব থেকে তথ্য সংগ্রহ করা যায়নি। কিছুক্ষণ পর আবার চেষ্টা করুন।'
        : 'Unable to collect web data right now. Please try again shortly.',
  };
}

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
app.use((err, _req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON request body.' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request payload is too large.' });
  }
  return next(err);
});

app.get('/api/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return res.json({ ok: true, geminiConfigured: Boolean(getAi()) });
});

app.post('/api/web', webRateLimit, async (req, res) => {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return res.status(400).json({ error: 'Invalid request payload.' });
  }

  const lang = req.body.lang === 'bn' ? 'bn' : 'en';
  if (typeof req.body.query !== 'string') {
    return res.status(400).json({
      error: lang === 'bn' ? 'অনুসন্ধানের প্রশ্ন লিখুন।' : 'Please enter a valid text query.',
    });
  }

  const sanitized = req.body.query.replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
  const query = sanitized.slice(0, MAX_QUERY_LENGTH).trim();

  if (!query) {
    return res.status(400).json({
      error: lang === 'bn' ? 'অনুসন্ধানের প্রশ্ন লিখুন।' : 'Please enter a query to collect web data.',
    });
  }

  const ai = getAi();
  if (!ai) {
    return res.status(500).json({
      error:
        lang === 'bn'
          ? 'সার্ভারে GEMINI_API_KEY সেট করা নেই। Settings > Secrets থেকে API কী যোগ করুন।'
          : 'Server GEMINI_API_KEY is not configured. Please add it in Settings > Secrets.',
    });
  }

  const urlMatches = query.match(/https?:\/\/[^\s<>()]+/gi) || [];
  const hasUrl = urlMatches.some((u) => isSafePublicHttpUrl(u));
  const groundedInstruction =
    lang === 'bn'
      ? 'You are ULTRON, a crisp personal AI assistant. Use web search and URL context tools to collect current, accurate facts from the web. Respond in natural Bengali (বাংলা) with 2 to 4 concise plain-text lines (no markdown asterisks, bullets, or headers) suitable for both UI cards and voice readout.'
      : 'You are ULTRON, a crisp personal AI assistant. Use web search and URL context tools to collect current, accurate facts from the web. Respond in concise English with 2 to 4 crisp plain-text lines (no markdown asterisks, bullets, or headers) suitable for both UI cards and voice readout.';
  const directInstruction =
    lang === 'bn'
      ? 'You are ULTRON, a crisp personal AI assistant. Answer the user query clearly and accurately in natural Bengali (বাংলা) with 2 to 4 concise plain-text lines (no markdown asterisks, bullets, or headers) suitable for both UI cards and voice readout. If the question asks for live real-time prices, scores, or breaking news that cannot be verified without live web search, state that clearly instead of guessing.'
      : 'You are ULTRON, a crisp personal AI assistant. Answer the user query clearly and accurately in concise English with 2 to 4 crisp plain-text lines (no markdown asterisks, bullets, or headers) suitable for both UI cards and voice readout. If the question asks for live real-time prices, scores, or breaking news that cannot be verified without live web search, state that clearly instead of guessing.';

  const attemptDefs = [
    {
      model: 'gemini-4-hydrogen',
      tools: hasUrl ? [{ googleSearch: {} }, { urlContext: {} }] : [{ googleSearch: {} }],
      systemInstruction: groundedInstruction,
      thinking: true,
    },
  ];
  if (hasUrl) {
    attemptDefs.push({
      model: 'gemini-4-hydrogen',
      tools: [{ urlContext: {} }],
      systemInstruction: groundedInstruction,
      thinking: true,
    });
  }
  attemptDefs.push(
    {
      model: 'gemini-4-hydrogen',
      tools: null,
      systemInstruction: directInstruction,
      thinking: true,
    },
    {
      model: 'gemini-3.1-flash-lite',
      tools: null,
      systemInstruction: directInstruction,
      thinking: false,
    },
    {
      model: 'gemini-4-hydrogen',
      tools: null,
      systemInstruction: directInstruction,
      thinking: true,
    },
    {
      model: 'gemini-3.1-flash-lite',
      tools: null,
      systemInstruction: directInstruction,
      thinking: false,
    },
  );

  const isAuthError = (err) => {
    const status = Number(err?.status || err?.code || 0);
    const msg = String(err?.message || '');
    return (
      status === 401 ||
      status === 403 ||
      (status === 400 && /API_KEY_INVALID|API key not valid/i.test(msg)) ||
      /API_KEY_INVALID|API key not valid/i.test(msg)
    );
  };

  const isQuotaError = (err) => {
    const status = Number(err?.status || err?.code || 0);
    const msg = String(err?.message || '');
    return status === 429 || /RESOURCE_EXHAUSTED/i.test(msg);
  };

  const isTransientError = (err) => {
    const status = Number(err?.status || err?.code || 0);
    return status === 500 || status === 503 || status === 504 || status === 0 || err?.code === 'UPSTREAM_TIMEOUT' || err?.name === 'AbortError';
  };

  const runAttempt = (def, timeoutMs) => {
    const ac = new AbortController();
    const config = { systemInstruction: def.systemInstruction, abortSignal: ac.signal };
    if (def.tools && def.tools.length) config.tools = def.tools;
    if (def.thinking) config.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
    const timer = setTimeout(() => {
      try {
        ac.abort();
      } catch {
        // ignore abort error
      }
    }, timeoutMs);
    return withTimeout(
      ai.models.generateContent({
        model: def.model,
        contents: `Current date: ${new Date().toISOString().slice(0, 10)}. Request: ${query}`,
        config,
      }),
      timeoutMs,
    ).finally(() => clearTimeout(timer));
  };

  try {
    let response = null;
    let lastErr = null;
    const deadline = Date.now() + GEMINI_TIMEOUT_MS;

    for (let i = 0; i < attemptDefs.length; i++) {
      const def = attemptDefs[i];
      const remaining = deadline - Date.now();
      if (remaining < 1500) break;
      try {
        response = await runAttempt(def, Math.min(GEMINI_HTTP_TIMEOUT_MS, remaining));
        break;
      } catch (err) {
        lastErr = err;
        if (isAuthError(err)) throw err;
        const hasTools = Boolean(def.tools && def.tools.length);
        if (hasTools && (isQuotaError(err) || Number(err?.status || 0) === 400 || Number(err?.status || 0) === 403)) {
          continue;
        }
        if (isTransientError(err)) {
          if (!hasTools && deadline - Date.now() > 3000) {
            await new Promise((r) => setTimeout(r, 350));
          }
          continue;
        }
        if (!hasTools && isQuotaError(err)) {
          continue;
        }
        throw err;
      }
    }

    if (!response) {
      throw lastErr || new Error('No response from Gemini');
    }

    const partsText = (response.candidates?.[0]?.content?.parts || [])
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
    const rawText = (response.text ?? partsText ?? '').trim();
    const cleanLine = (s) => s.replace(/^\s*(?:[*•\-]+|\d+[.)])\s+/, '').replace(/[*_`#]+/g, '').trim();
    const lines = rawText
      .split(/\r?\n+/)
      .map(cleanLine)
      .filter(Boolean)
      .slice(0, 6);

    const rawChunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
    const urlMeta = response.candidates?.[0]?.urlContextMetadata?.urlMetadata || [];
    const seen = new Set();
    const sources = [];
    const pushSource = (uri, title) => {
      if (!uri || typeof uri !== 'string' || sources.length >= 6) return;
      try {
        const u = new URL(uri);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
        if (seen.has(u.href)) return;
        seen.add(u.href);
        sources.push({
          uri: u.href,
          title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 120) : u.hostname,
        });
      } catch {
        // Ignore invalid URLs
      }
    };
    for (const ch of rawChunks) {
      pushSource(ch?.web?.uri, ch?.web?.title);
    }
    for (const um of urlMeta) {
      pushSource(um?.retrievedUrl, '');
    }

    if (!lines.length && !sources.length) {
      return res.status(502).json({
        error: lang === 'bn' ? 'ওয়েব থেকে কোনো তথ্য পাওয়া যায়নি।' : 'No web results were returned for that query.',
      });
    }

    const spoken = (lines.slice(0, 3).join('. ') || rawText).slice(0, 380);
    return res.json({ lines: lines.length ? lines : [rawText], spoken, sources });
  } catch (err) {
    const mapped = mapGeminiError(err, lang);
    console.error('Web data collection error:', mapped.status, err?.status || err?.code || 'UPSTREAM_ERROR');
    return res.status(mapped.status).json({ error: mapped.error });
  }
});

app.all('/api/*', (_req, res) => {
  return res.status(404).json({ error: 'API endpoint not found.' });
});

app.get(['/', '/index.html', '/ULTRON.html'], sendUltron);

app.get('/favicon.ico', (_req, res) => {
  return res.status(204).end();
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

app.listen(PORT, '0.0.0.0', () => {
  console.log(`ULTRON listening on http://0.0.0.0:${PORT}`);
});
