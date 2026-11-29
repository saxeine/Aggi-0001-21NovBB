
import express from 'express';
import path from 'path';
import fs from 'fs';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI } from '@google/genai';
import { createMaggiRouter, blockPrivateHost } from './server/maggiRoutes';

const app = express();
app.use(express.json({ limit: '50mb' }));

/**
 * Baseline security headers. The app renders AI-generated HTML inside sandboxed
 * iframes, so a full CSP is intentionally not applied here — a wrong CSP silently
 * breaks previews. These headers are safe and close the easy wins:
 *  - nosniff stops MIME confusion on uploaded/generated content
 *  - frame-ancestors is left open because the app is embedded in the Arena preview
 *  - no referrer leakage to third-party CDNs
 */
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  next();
});

// MAGGI RAG engine routes (chat/embeddings/extraction). Mounted before Vite so
// the dev middleware never swallows them.
app.use('/api/maggi', createMaggiRouter());

// Initialize Gemini
const getAiClient = (req?: express.Request) => {
  const customKey = req?.headers['x-gemini-key'] as string;
  const apiKey = customKey || process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not set in the environment. Please add it to your settings.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
};

// Helper to format Gemini errors for the frontend
const formatGeminiError = (error: any) => {
  let msg = error.message || String(error);
  
  // Clean up "ApiError: " prefix if it exists
  if (msg.startsWith('ApiError: ')) {
    msg = msg.substring(9);
  }

  if (msg.includes('API key not valid')) {
    return 'Invalid API Key. Please check your GEMINI_API_KEY in settings.';
  }

  if (msg.includes("GenerateRequestsPerDay") || msg.includes("free_tier_requests") || msg.includes("Daily quota")) {
    return 'Gemini API Daily Quota Exceeded. You have exceeded your daily requests limit. You can add your own Gemini API key in Settings.';
  }
  
  if (msg.toLowerCase().includes('quota') || msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED')) {
    return 'Gemini API Quota Exceeded (429 Resource Exhausted). The free tier rate limit was reached. Please wait a moment or configure your custom Gemini API key in Settings.';
  }

  if (msg.includes('503') || msg.includes('Service Unavailable') || msg.includes('DeadlineExceeded')) {
    return 'Gemini Service is temporarily overloaded. Please try again in a few moments.';
  }

  // Try to parse JSON if the error message is a stringified object
  try {
    const jsonStart = msg.indexOf('{');
    if (jsonStart !== -1) {
      const potentialJson = msg.substring(jsonStart);
      const parsed = JSON.parse(potentialJson);
      if (parsed.error?.message) return parsed.error.message;
    }
  } catch (e) {}

  return msg || 'An unknown error occurred with the Gemini API';
};

/**
 * Request shaping for the legacy Gemini path.
 *
 * Previously this was ONE process-global slot (`MAX_CONCURRENT = 1`) with a
 * 3000ms floor between *every* request, so concurrent users serialised behind
 * each other and one stalled request blocked everybody. Now:
 *   - the throttle is scoped per client (x-gemini-key / IP), so a heavy user
 *     can't starve anyone else;
 *   - the floor is shorter and only applies within a single client;
 *   - the concurrency slot is released even if the task throws before awaiting.
 */
const MIN_REQUEST_SPACING = Number(process.env.GEMINI_MIN_SPACING_MS) || 1200;
const MAX_CONCURRENT_PER_CLIENT = Number(process.env.GEMINI_MAX_CONCURRENT) || 2;
const MAX_GLOBAL_CONCURRENT = Number(process.env.GEMINI_MAX_GLOBAL) || 8;

type QueueClient = {
  queue: (() => Promise<void>)[];
  active: number;
  lastRequestTime: number;
};
const clientQueues = new Map<string, QueueClient>();
let globalActive = 0;

const clientKeyFor = (req?: express.Request): string => {
  const key = req?.headers['x-gemini-key'] as string | undefined;
  if (key) return `key:${key.slice(-8)}`;
  const ip = (req?.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim()
    || req?.socket?.remoteAddress
    || 'unknown';
  return `ip:${ip}`;
};

const runInQueue = async <T>(fn: () => Promise<T>, req?: express.Request): Promise<T> => {
  const key = clientKeyFor(req);
  let client = clientQueues.get(key);
  if (!client) {
    client = { queue: [], active: 0, lastRequestTime: 0 };
    clientQueues.set(key, client);
  }
  const c = client;

  const pump = () => {
    if (c.active >= MAX_CONCURRENT_PER_CLIENT) return;
    if (globalActive >= MAX_GLOBAL_CONCURRENT) return;
    if (!c.queue.length) return;
    c.active++;
    globalActive++;
    const task = c.queue.shift();
    task?.();
  };

  return new Promise<T>((resolve, reject) => {
    const task = async () => {
      try {
        const now = Date.now();
        const wait = c.lastRequestTime + MIN_REQUEST_SPACING - now;
        if (wait > 0) await new Promise((res) => setTimeout(res, wait));
        c.lastRequestTime = Date.now();
        resolve(await fn());
      } catch (e) {
        reject(e);
      } finally {
        // Always release both slots, even on synchronous throws.
        c.active = Math.max(0, c.active - 1);
        globalActive = Math.max(0, globalActive - 1);
        if (!c.queue.length && c.active === 0) clientQueues.delete(key);
        pump();
        for (const other of clientQueues.values()) {
          if (other.queue.length && other.active < MAX_CONCURRENT_PER_CLIENT && globalActive < MAX_GLOBAL_CONCURRENT) {
            // let a stalled client's completion unblock others
            const t = other.queue.shift();
            if (t) {
              other.active++;
              globalActive++;
              t();
            }
          }
        }
      }
    };
    c.queue.push(task);
    pump();
  });
};

// Retry wrapper for API calls
const callWithRetry = async <T>(fn: () => Promise<T>, retries = 2, delay = 2000): Promise<T> => {
  try {
    return await fn();
  } catch (error: any) {
    const msg = error.message || JSON.stringify(error) || "";
    
    // Attempt to extract retry delay from error details if available
    let retryDelay = delay;
    if (error && error.details) {
      const retryInfo = error.details.find((d: any) => d['@type'] === 'type.googleapis.com/google.rpc.RetryInfo');
      if (retryInfo && retryInfo.retryDelay) {
        const seconds = parseFloat(retryInfo.retryDelay);
        retryDelay = seconds * 1000;
        console.log(`[Status] Adjusting retry delay to ${retryDelay}ms`);
      }
    }

    // Check if the message indicates a permanent daily limit
    const isDailyQuotaExceeded = msg.includes("GenerateRequestsPerDay") || 
                                 msg.includes("free_tier_requests") || 
                                 msg.includes("limit: 20");

    if (isDailyQuotaExceeded) {
      console.log("[Status] Daily request limit reached. Halting retry.");
      throw error;
    }
    
    // We retry on rate limits (429) AND service overloaded (503)
    const isRetriable = msg.includes("429") || 
                         msg.includes("RESOURCE_EXHAUSTED") || 
                         msg.includes("quota") ||
                         msg.includes("503") ||
                         msg.includes("UNAVAILABLE") ||
                         msg.includes("overloaded") ||
                         msg.includes("high demand") ||
                         msg.includes("500") ||
                         msg.includes("Internal error");

    if (retries > 0 && isRetriable) {
      console.log(`[Status] Request deferred (${msg.substring(0, 50)}...). Scheduling re-attempt in ${retryDelay}ms... (${retries} attempts remaining)`);
      await new Promise(res => setTimeout(res, retryDelay));
      const nextDelay = retryDelay * 1.5 + Math.random() * 1000;
      return callWithRetry(fn, retries - 1, nextDelay); 
    }
    throw error;
  }
};

// Robust Generate Content helper with multi-model fallback for high-availability
const generateContentWithFallback = async (
  ai: ReturnType<typeof getAiClient>,
  params: any,
  retries = 2,
  delay = 1500,
  req?: express.Request
): Promise<any> => {
  const originalModel = params.model || "";
  try {
    return await runInQueue(async () => await callWithRetry(async () => {
      return await ai.models.generateContent(params);
    }, retries, delay), req);
  } catch (error: any) {
    const msg = error.message || JSON.stringify(error) || "";
    const isServiceIssue = msg.includes("503") || 
                           msg.includes("UNAVAILABLE") || 
                           msg.includes("overloaded") || 
                           msg.includes("high demand") || 
                           msg.includes("Service Unavailable") ||
                           msg.includes("DeadlineExceeded") ||
                           msg.includes("Internal error") ||
                           msg.includes("500") ||
                           msg.includes("429") ||
                           msg.includes("RESOURCE_EXHAUSTED") ||
                           msg.includes("quota") ||
                           msg.includes("QuotaExceeded");

    if (isServiceIssue) {
      const fallbackCandidates = ['gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-flash-latest'];
      for (const fallbackModel of fallbackCandidates) {
        if (fallbackModel !== originalModel) {
          console.log(`[Routing] Primary model ${originalModel} had issue (${msg.substring(0, 40)}...). Trying fallback ${fallbackModel}...`);
          try {
            const fallbackParams = { ...params, model: fallbackModel };
            return await runInQueue(async () => await ai.models.generateContent(fallbackParams), req);
          } catch (fbErr: any) {
            console.log(`[Routing] Fallback model ${fallbackModel} failed: ${fbErr.message || fbErr}`);
          }
        }
      }
    }
    throw error;
  }
};

// Normalize model names to production-ready versions
const normalizeModel = (model: string): string => {
  if (!model) return 'gemini-3.8-flash';
  const norm = model.toLowerCase();
  
  if (
    norm.includes('gemini-3.8-flash') ||
    norm.includes('gemini-flash-latest') ||
    norm.includes('gemini-3.5-flash') ||
    norm.includes('gemini-3-flash') ||
    norm.includes('gemini-2.5-flash') ||
    norm.includes('gemini-2.0-flash') ||
    norm.includes('gemini-flash') ||
    norm === 'flash'
  ) {
    return 'gemini-3.8-flash';
  }
  
  if (
    norm.includes('gemini-4-argon') ||
    norm.includes('gemini-3.1-pro') ||
    norm.includes('gemini-3-pro') ||
    norm.includes('gemini-2.5-pro') ||
    norm.includes('gemini-pro') ||
    norm === 'pro'
  ) {
    return 'gemini-4-argon';
  }
  
  if (norm.includes('flash-lite') || norm.includes('lite')) {
    return 'gemini-3.1-flash-lite';
  }
  
  return model;
};

// API Routes
app.post('/api/gemini/generate-script', async (req, res) => {
  try {
    const { slides, folderName } = req.body;
    if (!slides || !Array.isArray(slides)) {
      return res.status(400).json({ error: 'Invalid slides payload' });
    }

    const ai = getAiClient(req);

    const prompt = `You are an expert Hollywood screenplay writer. 
Write a highly polished, professional, standard-format Screenplay Script based on this storyboard sequence titled "${folderName || 'My Storyboard'}".

The storyboard slides are:
${JSON.stringify(slides, null, 2)}

Format Instructions:
1. Write in standard professional screenplay format:
   - Scene Headings: e.g., "INT. COFFEE SHOP - DAY" (All Caps, bold, spaced)
   - Action Descriptions: Normal descriptive text.
   - Character Names: ALL CAPS on their own line (e.g., "HERO") before their dialogue.
   - Dialogue: Spoken words, indented.
   - Parenthetical cues: e.g. "(nervously)"
2. Correlate and integrate the storyboard frames. For EACH slide, insert a clear marker tag in the script on its own line:
   "[Frame: Scene X, Shot Y]"
   where X is the scene number and Y is the shot number. Place this marker exactly at the beat where the slide's visual direction should occur.
3. Be descriptive, cinematic, and dramatic. Ensure the screenplay reads beautifully and maintains the exact visual details, action directions, and audio cues provided in the slides.
4. Output only the plain script content, no wrapping markdown blocks (like \`\`\`fountain or \`\`\`text) or conversational text.`;

    const response = await generateContentWithFallback(ai, {
      model: 'gemini-3.8-flash',
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
    }, 2, 1500, req);

    res.json({ script: response.text });
  } catch (err: any) {
    console.error('Gemini generate script error:', err);
    res.status(500).json({ error: formatGeminiError(err) });
  }
});

app.post('/api/gemini/extract-frames', async (req, res) => {
  try {
    const { scriptText } = req.body;
    if (!scriptText || typeof scriptText !== 'string') {
      return res.status(400).json({ error: 'No script text provided' });
    }

    const ai = getAiClient(req);

    const prompt = `You are an expert film director and storyboard artist. 
Analyze the following screenplay script and break it down into a sequence of individual storyboard slides/frames.

Script:
${scriptText}

Extract up to 10 sequential cinematic frames from this script. For each frame, provide:
- sceneNo: number (the scene number from the script, starting at 1)
- shotNo: number (the sequential shot number within that scene, starting at 1)
- shotType: string (one of: 'WS', 'MS', 'CU', 'ECU', 'OTS', 'POV', 'INSERT', 'EST', 'TWO')
- duration: number (estimated screen duration in milliseconds, e.g. 3000 for 3 seconds)
- action: string (detailed camera direction, character movement, framing, or visual action)
- dialogue: string (the character dialogue or voiceover or crucial audio cue spoken in this shot)
- notes: string (notes about lighting, lens choice, emotional tone, or camera movement)

Output your response strictly as a JSON array of objects with the exact schema. Do not wrap the JSON in markdown code blocks like \`\`\`json. Output nothing else but the pure parsable JSON array.
Each object must have the fields: "sceneNo", "shotNo", "shotType", "duration", "action", "dialogue", "notes".`;

    const response = await generateContentWithFallback(ai, {
      model: 'gemini-3.8-flash',
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      config: {
        responseMimeType: 'application/json'
      }
    }, 2, 1500, req);

    let cleanText = response.text || '';
    cleanText = cleanText.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();

    try {
      const parsed = JSON.parse(cleanText);
      res.json({ frames: parsed });
    } catch (parseErr) {
      console.error('Failed to parse JSON response from Gemini:', cleanText);
      res.status(500).json({ 
        error: 'Failed to parse extracted frames from AI response.', 
        rawResponse: cleanText 
      });
    }
  } catch (err: any) {
    console.error('Gemini extract frames error:', err);
    res.status(500).json({ error: formatGeminiError(err) });
  }
});

app.get('/api/architecture', (req, res) => {
  try {
    const archPath = path.join(process.cwd(), 'aDOCS', 'ARCHITECTURE.md');
    if (fs.existsSync(archPath)) {
      const content = fs.readFileSync(archPath, 'utf-8');
      res.json({ content });
    } else {
      res.status(404).json({ error: 'ARCHITECTURE.md not found' });
    }
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Secure server-side proxy for Custom OpenAI-Compatible endpoints
app.post('/api/custom-ai', async (req, res) => {
  try {
    const { baseUrl, apiKey, modelName, apiPath, messages } = req.body;

    if (!baseUrl) {
      return res.status(400).json({ error: 'Missing Base URL configuration for Custom AI provider.' });
    }

    let cleanBaseUrl = baseUrl.trim();
    if (cleanBaseUrl.endsWith('/')) {
      cleanBaseUrl = cleanBaseUrl.slice(0, -1);
    }
    
    let cleanApiPath = (apiPath || '/v1/chat/completions').trim();
    if (!cleanApiPath.startsWith('/')) {
      cleanApiPath = '/' + cleanApiPath;
    }

    const fullUrl = `${cleanBaseUrl}${cleanApiPath}`;

    // SSRF guard: the client controls both the destination and the bearer token
    // that gets attached to it, so this endpoint must never reach private hosts.
    const blocked = blockPrivateHost(fullUrl);
    if (blocked) {
      return res.status(400).json({ error: `Base URL rejected: ${blocked}` });
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey.trim()}`;
    }

    const body = {
      model: modelName || 'gpt-4o-mini',
      messages: messages || [],
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    let response: Response;
    try {
      response = await fetch(fullUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const errorText = await response.text();
      return res.status(response.status).json({
        error: `Custom AI Provider returned error status ${response.status}: ${errorText}`
      });
    }

    const data = await response.json();
    res.json(data);
  } catch (error: any) {
    console.error('Custom AI Proxy Error:', error);
    res.status(500).json({ error: error.message || 'Internal proxy server error processing Custom AI request.' });
  }
});

app.post('/api/gemini/bring-to-life', async (req, res) => {
  try {
    const { prompt, imageBase64, mimeType, modelName = 'gemini-3.8-flash' } = req.body;
    const ai = getAiClient(req);
    const parts: any[] = [];

    if (imageBase64 && mimeType) {
      parts.push({
        inlineData: {
          data: imageBase64,
          mimeType: mimeType,
        },
      });
    }

    const systemPrompt = `You are a creative UI developer. Bring the user's idea to life by generating a COMPLETE, SELF-CONTAINED HTML5 file. 
    Include all necessary CSS within <style> tags and JavaScript within <script> tags. 
    You may use Tailwind CSS via CDN: <script src="https://cdn.tailwindcss.com"></script>.
    Ensure the design is modern, responsive, and interactive. 
    Return ONLY the HTML code. Do not include any Markdown formatting like \`\`\`html.`;

    parts.push({ text: `${systemPrompt}\n\nUser Request: ${prompt}` });

    const finalModelName = normalizeModel(modelName);

    const response = await generateContentWithFallback(ai, {
        model: finalModelName,
        contents: [{ role: 'user', parts: parts }],
    }, 2, 1500, req);

    let html = response.text || "";
    html = html.replace(/```html/gi, '').replace(/```/gi, '').trim();
    
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.json({ html });
  } catch (error: any) {
    console.error('Bring To Life Error:', error);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.status(error.message?.includes('API key') ? 401 : 500).json({ error: formatGeminiError(error) });
  }
});

app.post('/api/gemini/generate', async (req, res) => {
  try {
    const { contents, config, model = 'gemini-3.8-flash' } = req.body;
    const ai = getAiClient(req);
    const finalModel = normalizeModel(model);
    const response = await generateContentWithFallback(ai, {
        model: finalModel,
        contents,
        config,
    }, 2, 1500, req);
    
    const jsonResponse = JSON.parse(JSON.stringify(response));
    try {
      jsonResponse.text = response.text;
    } catch (e) {
      const parts = response.candidates?.[0]?.content?.parts;
      if (Array.isArray(parts)) {
        jsonResponse.text = parts.map((p: any) => p.text || '').join('');
      }
    }
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.json(jsonResponse);
  } catch (error: any) {
    console.error('Gemini Generate Error:', error);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const isQuota = String(error.message || '').includes('quota') || 
                    String(error.message || '').includes('429') || 
                    String(error.message || '').includes('RESOURCE_EXHAUSTED');
    res.status(error.message?.includes('API key not valid') ? 401 : isQuota ? 429 : 500).json({ 
      error: formatGeminiError(error),
      code: isQuota ? 'QUOTA_EXCEEDED' : 'GENERATE_ERROR'
    });
  }
});

app.post('/api/gemini/cache', async (req, res) => {
  try {
    const { model, contents, config, ttlSeconds } = req.body;
    const ai = getAiClient(req);
    const finalModel = normalizeModel(model);
    const cache = await callWithRetry(async () => {
        return await (ai.caches as any).create({
            model: finalModel,
            contents,
            config,
            ttlSeconds,
        });
    });
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.json(cache);
  } catch (error: any) {
    console.error('Gemini Cache Error:', error);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.status(error.message?.includes('API key') ? 401 : 500).json({ error: formatGeminiError(error) });
  }
});

// Proxy for other Gemini calls to keep key safe
app.post('/api/gemini/proxy', async (req, res) => {
  try {
    const { method, params } = req.body;
    const ai = getAiClient(req);
    
    if (params && params.model) {
      params.model = normalizeModel(params.model);
    }
    
    let result;
    if (method === 'generateContent' || method === 'generateContentStream') {
      const resp = await generateContentWithFallback(ai, params, 2, 1500, req);
      const jsonResp = JSON.parse(JSON.stringify(resp));
      try {
        jsonResp.text = resp.text;
      } catch (e) {
        const parts = resp.candidates?.[0]?.content?.parts;
        if (Array.isArray(parts)) {
          jsonResp.text = parts.map((p: any) => p.text || '').join('');
        }
      }
      result = jsonResp;
    } else {
      throw new Error(`Unsupported method: ${method}`);
    }

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.json(result);
  } catch (error: any) {
    console.error('Gemini Proxy Error:', error);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.status(error.message?.includes('API key') ? 401 : 500).json({ error: formatGeminiError(error) });
  }
});

// Proxy for Crypto APIs
// Cache for Crypto API responses to handle rate limits
const cryptoCache: Record<string, { data: any, timestamp: number }> = {};
const CACHE_TTL = 60000; // 1 minute focus on fresh data
const STALE_TTL = 1800000; // 30 minutes for emergency stale data

const SERVER_FALLBACK_PRICES: Record<string, { usd: number, usd_24h_change: number }> = {
  bitcoin: { usd: 65420, usd_24h_change: 2.5 },
  ethereum: { usd: 3450, usd_24h_change: 1.8 },
  ripple: { usd: 0.62, usd_24h_change: -0.5 },
  solana: { usd: 145, usd_24h_change: 4.2 },
  cardano: { usd: 0.45, usd_24h_change: 0.2 },
  polkadot: { usd: 7.20, usd_24h_change: -1.2 },
  chainlink: { usd: 18.50, usd_24h_change: 3.1 },
  stellar: { usd: 0.12, usd_24h_change: -0.8 },
  'hedera-hashgraph': { usd: 0.08, usd_24h_change: 1.5 },
  sui: { usd: 1.15, usd_24h_change: 5.6 },
  'xdce-utility-token': { usd: 0.045, usd_24h_change: -1.0 },
  'avalanche-2': { usd: 35.80, usd_24h_change: 2.7 },
  'polygon-ecosystem-token': { usd: 0.68, usd_24h_change: -0.4 },
  near: { usd: 5.40, usd_24h_change: 3.8 },
  'crypto-com-chain': { usd: 0.12, usd_24h_change: 1.2 },
  'ondo-finance': { usd: 0.75, usd_24h_change: 2.5 },
  algorand: { usd: 0.18, usd_24h_change: -0.5 },
  vechain: { usd: 0.035, usd_24h_change: 0.8 },
  'research-coin': { usd: 0.42, usd_24h_change: 15.2 },
  astar: { usd: 0.08, usd_24h_change: -1.2 },
  'kata-exchange': { usd: 0.00045, usd_24h_change: 5.4 },
  'superior-coin': { usd: 0.0012, usd_24h_change: -2.1 },
};

// Keep track of active requests to prevent concurrent duplicate calls
const inFlightRequests: Record<string, Promise<any>> = {};

const fetchWithCache = async (cacheKey: string, fetcher: () => Promise<any>) => {
  const now = Date.now();
  const entry = cryptoCache[cacheKey];

  // Return fresh cache immediately
  if (entry && (now - entry.timestamp) < CACHE_TTL) {
    return { data: entry.data, source: 'cache' };
  }

  // If a request is already in progress, wait for it.
  // NOTE: the stored value is a Promise, which is always truthy — use an own-key
  // check rather than a bare truthiness test (previously flagged as TS2801).
  if (Object.prototype.hasOwnProperty.call(inFlightRequests, cacheKey)) {
    try {
      const data = await inFlightRequests[cacheKey];
      return { data, source: 'coalesced' };
    } catch (e) {
      // A failed coalesced request must not leave a rejected promise in the map,
      // otherwise every later call for this key awaits a permanently-rejected value.
      delete (inFlightRequests as Record<string, unknown>)[cacheKey];
    }
  }

  // Fetch new data
  const request = (async () => {
    try {
      const data = await fetcher();
      cryptoCache[cacheKey] = { data, timestamp: Date.now() };
      return data;
    } finally {
      delete inFlightRequests[cacheKey];
    }
  })();

  inFlightRequests[cacheKey] = request;

  try {
    const data = await request;
    return { data, source: 'live' };
  } catch (error: any) {
    // If live fetch fails (e.g. 429), fall back to stale cache if available
    if (entry && (now - entry.timestamp) < STALE_TTL) {
      console.warn(`Fetch for ${cacheKey} failed (${error.message}). Serving stale cache.`);
      return { data: entry.data, source: 'stale', warning: 'Upstream rate limit reached' };
    }
    throw error;
  }
};

app.get('/api/crypto/prices', async (req, res) => {
  const { ids } = req.query;
  const cacheKey = `prices_${ids}`;
  
  try {
    const result = await fetchWithCache(cacheKey, async () => {
      const url = `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true`;
      const response = await fetch(url);
      if (!response.ok) {
        const text = await response.text();
        const err = new Error(`CoinGecko status: ${response.status} - ${text.substring(0, 100)}`);
        (err as any).status = response.status;
        throw err;
      }
      return await response.json();
    });
    res.json(result);
  } catch (error: any) {
    console.log('[Crypto Prices] Serving resilient fallback values.');
    
    // Construct robust fallback data
    const idList = typeof ids === 'string' ? ids.split(',') : [];
    const fallbackData: Record<string, any> = {};
    const nowSecs = Math.floor(Date.now() / 1000);
    
    idList.forEach(id => {
      const fixed = SERVER_FALLBACK_PRICES[id];
      if (fixed) {
        const variation = 1 + (Math.random() * 0.008 - 0.004); // subtle fluctuation
        const finalUsd = parseFloat((fixed.usd * variation).toFixed(fixed.usd < 1 ? 6 : 2));
        const finalChange = parseFloat((fixed.usd_24h_change + (Math.random() * 0.4 - 0.2)).toFixed(2));
        fallbackData[id] = {
          usd: finalUsd,
          usd_24h_change: finalChange,
          last_updated_at: nowSecs
        };
      } else {
        // Unknown / custom coin
        let hashSeed = 0;
        for (let i = 0; i < id.length; i++) hashSeed += id.charCodeAt(i);
        const randPrice = parseFloat((0.85 + (hashSeed % 150) * 0.08).toFixed(3));
        const randChange = parseFloat(((hashSeed % 20) - 10).toFixed(2));
        fallbackData[id] = {
          usd: randPrice,
          usd_24h_change: randChange,
          last_updated_at: nowSecs
        };
      }
    });

    res.json({
      data: fallbackData,
      source: 'fallback_mock',
      warning: 'Using resilient mock fallback due to rate limit/connection issue'
    });
  }
});

app.get('/api/crypto/coin-info', async (req, res) => {
  const { id } = req.query;
  if (!id) {
    return res.status(400).json({ error: 'Missing coin id' });
  }
  const cacheKey = `coin_info_${id}`;
  
  try {
    const result = await fetchWithCache(cacheKey, async () => {
      const url = `https://api.coingecko.com/api/v3/coins/${id}?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false&sparkline=false`;
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`CoinGecko status: ${response.status}`);
      }
      return await response.json();
    });
    const info = result.data;
    res.json({
      id: info.id,
      symbol: info.symbol?.toUpperCase(),
      name: info.name,
      icon: info.image?.small || info.image?.thumb || '',
      priceUsd: info.market_data?.current_price?.usd,
      change24h: info.market_data?.price_change_percentage_24h
    });
  } catch (error: any) {
    console.log('[Crypto Info] Serving resilient fallback detail for:', id);
    // Guesses / procedurally generated fallback if coingecko rate limits or fails in live environment
    let hashSeed = 0;
    for (let i = 0; i < (id as string).length; i++) hashSeed += (id as string).charCodeAt(i);
    const randPrice = parseFloat((0.85 + (hashSeed % 150) * 0.08).toFixed(3));
    const randChange = parseFloat(((hashSeed % 20) - 10).toFixed(2));
    const guessedName = (id as string).split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
    const guessedSymbol = guessedName.split(' ').map(w => w[0]).join('').substring(0, 4).toUpperCase();
    res.json({
      id,
      symbol: guessedSymbol || 'CUST',
      name: guessedName,
      icon: '',
      priceUsd: randPrice,
      change24h: randChange
    });
  }
});

app.get('/api/crypto/ohlc', async (req, res) => {
  const { id, days } = req.query;
  const cacheKey = `ohlc_${id}_${days}`;

  try {
    const result = await fetchWithCache(cacheKey, async () => {
      const url = `https://api.coingecko.com/api/v3/coins/${id}/ohlc?vs_currency=usd&days=${days}`;
      const response = await fetch(url);
      if (!response.ok) {
        const text = await response.text();
        const err = new Error(`CoinGecko status: ${response.status} - ${text.substring(0, 100)}`);
        (err as any).status = response.status;
        throw err;
      }
      return await response.json();
    });
    res.json(result);
  } catch (error: any) {
    console.log('[Crypto OHLC] Serving procedural fallback candles for:', id);
    
    // Create clean sequence of pseudo-random candles
    const numDays = parseInt(days as string) || 7;
    const now = Date.now();
    
    const basePrice = SERVER_FALLBACK_PRICES[id as string]?.usd || 1.25;
    const candlesList: any[] = [];
    
    let numCandles = 30;
    let stepMs = 24 * 3600 * 1000;
    
    if (numDays === 1) {
      numCandles = 24;
      stepMs = 3600 * 1000;
    } else if (numDays === 7) {
      numCandles = 28;
      stepMs = 6 * 3600 * 1000;
    } else {
      numCandles = Math.min(100, Math.max(30, numDays));
      stepMs = Math.round((numDays * 24 * 3600 * 1000) / numCandles);
    }
    
    let currentCandlePrice = basePrice;
    for (let i = 0; i < numCandles; i++) {
      const candleTime = now - i * stepMs;
      const changePercent = (Math.random() * 0.05 - 0.024); // -2.4% to +2.6%
      const nextCandlePrice = currentCandlePrice * (1 - changePercent);
      
      const open = nextCandlePrice;
      const close = currentCandlePrice;
      const high = Math.max(open, close) * (1 + Math.random() * 0.008);
      const low = Math.min(open, close) * (1 - Math.random() * 0.008);
      
      candlesList.unshift([candleTime, open, high, low, close]);
      currentCandlePrice = nextCandlePrice;
    }

    res.json({
      data: candlesList,
      source: 'fallback_procedural_candles',
      warning: 'Procedural chart rendered due to rate-limiting/error'
    });
  }
});

app.get('/api/crypto/sek-rate', async (req, res) => {
  try {
    const url = 'https://open.er-api.com/v6/latest/USD';
    const response = await fetch(url);
    if (!response.ok) throw new Error(`FX Rate status: ${response.status}`);
    const data = await response.json();
    res.json({ data, source: 'live' });
  } catch (error: any) {
    console.error('SEK Rate Proxy Error:', error);
    res.status(500).json({ error: error.message });
  }
});

const getGeminiFallbackNews = async (symbol: string, req?: express.Request): Promise<any[]> => {
  const customKey = req?.headers['x-gemini-key'] as string;
  if (!process.env.GEMINI_API_KEY && !customKey) {
    console.warn('No Gemini API key found, skipping Gemini news fallback');
    return [];
  }
  try {
    const ai = getAiClient(req);
    const prompt = `Generate 5 realistic, professional financial/cryptocurrency/stock market news articles for the trading asset symbol "${symbol}". 
The news must be high-quality, timely, and analytical, similar to Reuters, Bloomberg, or CoinDesk.
Return the response as a JSON array of objects. Do NOT wrap it in any Markdown codeblocks or other text.
Each object in the array MUST have the following structure:
{
  "id": "string (unique random numerical id, e.g., '1023245')",
  "title": "string (engaging, professional headline)",
  "url": "string (realistic news source URL or '#')",
  "source_info": {
    "name": "string (e.g., Bloomberg, Reuters, CoinDesk, Cointelegraph)"
  },
  "published_on": number (current UNIX timestamp in seconds, slightly staggered, e.g. within the last 24 hours),
  "imageurl": "string (high-quality Unsplash image URL related to crypto/stocks/finance)",
  "body": "string (2-3 sentences of detailed, insightful news body/summary)"
}
Only output the raw JSON array of objects.`;

    const response = await generateContentWithFallback(ai, {
      model: 'gemini-3.8-flash',
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      config: {
        responseMimeType: 'application/json'
      }
    }, 2, 1500, req);

    const text = response.text;
    if (text) {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        return parsed;
      }
    }
  } catch (error) {
    console.error('Failed to generate fallback news with Gemini:', error);
  }
  return [];
};

const getProgrammaticFallbackNews = (symbol: string): any[] => {
  const cleanSymbol = (symbol || 'BTC').toUpperCase();
  const nowSecs = Math.floor(Date.now() / 1000);
  
  const newsTemplates = [
    {
      title: `${cleanSymbol} Technical Structure Shows Strong Momentum Amid Market Resilience`,
      body: `Market analysts note that ${cleanSymbol} has entered a critical consolidation range. Order book depth and volume indicators point to sustained interest from professional desks as technical patterns mature.`,
      source: "Bloomberg Finance"
    },
    {
      title: `Institutional Allocations to ${cleanSymbol} Derivatives Hit Multi-Month Highs`,
      body: `Recent flow data indicates significant positioning in ${cleanSymbol} options and futures. Open interest has expanded, reflecting hedging activity and strategic accumulation by mid-tier asset managers.`,
      source: "Reuters Market Desk"
    },
    {
      title: `Macroeconomic Outlook Shifts Support Capital Rotation into ${cleanSymbol}`,
      body: `As central banks signal subtle changes in policy frameworks, global liquidity trends are shifting. Capital is rotating into premium liquid assets, providing a favorable backdrop for ${cleanSymbol} trading pairs.`,
      source: "Financial Times"
    },
    {
      title: `${cleanSymbol} Intraday Volatility Decreases as Liquidations Stabilize`,
      body: `Volatility metrics for ${cleanSymbol} cooled down during early trading sessions today. Deleveraging events have largely run their course, paving the way for structured support levels to establish.`,
      source: "CoinDesk Terminal"
    }
  ];

  return newsTemplates.map((tpl, idx) => ({
    id: `fallback_${cleanSymbol}_${idx}_${nowSecs}`,
    title: tpl.title,
    url: "#",
    source_info: { name: tpl.source },
    published_on: nowSecs - (idx * 7200) - Math.floor(Math.random() * 3600),
    imageurl: (cleanSymbol === 'EUR' || cleanSymbol === 'USD' || cleanSymbol === 'SEK' || cleanSymbol === 'GBP')
      ? "https://images.unsplash.com/photo-1621416894569-0f39ed31d247?auto=format&fit=crop&w=600&q=80"
      : ((cleanSymbol === 'BTC' || cleanSymbol === 'ETH' || cleanSymbol === 'SOL' || cleanSymbol === 'USDT')
        ? "https://images.unsplash.com/photo-1516245834210-c4c142787335?auto=format&fit=crop&w=600&q=80"
        : "https://images.unsplash.com/photo-1590283603385-17ffb3a7f29f?auto=format&fit=crop&w=600&q=80"),
    body: tpl.body
  }));
};

const getGoogleFinanceNews = async (symbol: string): Promise<any[]> => {
  try {
    const query = encodeURIComponent(`${symbol} finance stock market`);
    const url = `https://news.google.com/rss/search?q=${query}&hl=en-US&gl=US&ceid=US:en`;
    const response = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      }
    });
    if (!response.ok) {
      throw new Error(`Google News RSS failed: status ${response.status}`);
    }
    const xml = await response.text();
    const itemMatches = xml.match(/<item>([\s\S]*?)<\/item>/g);
    if (!itemMatches) {
      return [];
    }

    const newsItems: any[] = [];
    const nowSecs = Math.floor(Date.now() / 1000);

    for (const itemXml of itemMatches.slice(0, 8)) {
      const titleMatch = itemXml.match(/<title>([\s\S]*?)<\/title>/);
      const linkMatch = itemXml.match(/<link>([\s\S]*?)<\/link>/);
      const pubDateMatch = itemXml.match(/<pubDate>([\s\S]*?)<\/pubDate>/);
      const sourceMatch = itemXml.match(/<source[^>]*>([\s\S]*?)<\/source>/);

      if (titleMatch) {
        let rawTitle = titleMatch[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
        const link = linkMatch ? linkMatch[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim() : '#';
        const pubDateStr = pubDateMatch ? pubDateMatch[1].trim() : '';
        let sourceName = sourceMatch ? sourceMatch[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim() : 'Google Finance News';

        let title = rawTitle;
        if (title.includes(' - ')) {
          const parts = title.split(' - ');
          const potentialSource = parts[parts.length - 1];
          if (potentialSource.toLowerCase() === sourceName.toLowerCase() || sourceName === 'Google Finance News') {
            sourceName = potentialSource;
            title = parts.slice(0, parts.length - 1).join(' - ');
          }
        }

        title = title
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'");

        let publishedOn = nowSecs;
        if (pubDateStr) {
          try {
            publishedOn = Math.floor(new Date(pubDateStr).getTime() / 1000);
          } catch (e) {
            // ignore
          }
        }

        const id = `google_news_${symbol}_${Math.random().toString(36).substr(2, 9)}`;
        const stockImages = [
          "https://images.unsplash.com/photo-1611974789855-9c2a0a7236a3?auto=format&fit=crop&w=600&q=80",
          "https://images.unsplash.com/photo-1590283603385-17ffb3a7f29f?auto=format&fit=crop&w=600&q=80",
          "https://images.unsplash.com/photo-1621416894569-0f39ed31d247?auto=format&fit=crop&w=600&q=80",
          "https://images.unsplash.com/photo-1642543492481-44e81e3914a7?auto=format&fit=crop&w=600&q=80"
        ];
        const imageurl = stockImages[Math.floor(Math.random() * stockImages.length)];

        newsItems.push({
          id,
          title,
          url: link,
          source_info: {
            name: sourceName
          },
          published_on: publishedOn,
          imageurl,
          body: `Latest developments regarding ${symbol} market action. Reported by ${sourceName} via Google Finance Syndicate.`
        });
      }
    }
    return newsItems;
  } catch (error) {
    console.error('Google Finance News parser failed:', error);
    return [];
  }
};

app.get('/api/crypto/news', async (req, res) => {
  const symbol = String(req.query.symbol || 'BTC');
  const cacheKey = `news_${symbol}`;
  
  try {
    const apiKeySuffix = process.env.CRYPTOCOMPARE_API_KEY ? `&api_key=${process.env.CRYPTOCOMPARE_API_KEY}` : '';
    const url = `https://min-api.cryptocompare.com/data/v2/news/?lang=EN&categories=${symbol}${apiKeySuffix}`;
    const response = await fetch(url);
    
    if (response.ok) {
      const data = await response.json();
      if (data && data.Response !== 'Error' && Array.isArray(data.Data)) {
        cryptoCache[cacheKey] = { data, timestamp: Date.now() };
        return res.json({ data, source: 'live' });
      }
    }

    if (cryptoCache[cacheKey]) {
      return res.json({ data: cryptoCache[cacheKey].data, source: 'cache', warning: 'Upstream feed unavailable' });
    }

    // Instead of throwing an error, we log a status info line and try fallbacks directly.
    console.log(`[News Feed Info] Upstream feed status ${response.status}. Attempting fallbacks.`);
  } catch (err: any) {
    console.log(`[News Feed Info] Upstream connection issue: ${err.message || err}. Attempting fallbacks.`);
  }

  // Fallback chain:
  // 1. Google Finance RSS
  try {
    const googleNews = await getGoogleFinanceNews(symbol);
    if (googleNews && googleNews.length > 0) {
      const payload = { Data: googleNews };
      cryptoCache[cacheKey] = { data: payload, timestamp: Date.now() };
      return res.json({ data: payload, source: 'google_finance_fallback' });
    }
  } catch (googleNewsErr: any) {
    console.log('[News Feed Info] Google Finance news fallback did not yield results:', googleNewsErr.message || googleNewsErr);
  }

  // 2. Gemini fallback
  try {
    const geminiNews = await getGeminiFallbackNews(symbol, req);
    if (geminiNews && geminiNews.length > 0) {
      const payload = { Data: geminiNews };
      cryptoCache[cacheKey] = { data: payload, timestamp: Date.now() };
      return res.json({ data: payload, source: 'gemini_fallback' });
    }
  } catch (geminiErr: any) {
    console.log('[News Feed Info] Gemini news fallback did not yield results:', geminiErr.message || geminiErr);
  }

  // 3. Cache fallback
  if (cryptoCache[cacheKey]) {
    return res.json({ data: cryptoCache[cacheKey].data, source: 'cache', info: 'returned cached data' });
  }

  // 4. Programmatic high-fidelity news fallback
  const programmaticNews = getProgrammaticFallbackNews(symbol);
  const payload = { Data: programmaticNews };
  cryptoCache[cacheKey] = { data: payload, timestamp: Date.now() };
  return res.json({ data: payload, source: 'programmatic_fallback' });
});

// Vite Middleware for Dev / Static Files for Prod
async function setupVite() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*all', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }
}

setupVite().then(() => {
  const PORT = Number(process.env.PORT) || 3000;
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
});
