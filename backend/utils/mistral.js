/**
 * AI chat helpers for public chatbot and admin AI Matters.
 *
 * Providers (tried in order): Gemini (main, if GEMINI_API_KEY / GOOGLE_API_KEY set),
 * Groq (speed backup, if GROQ_API_KEY set), then Mistral (last, if MISTRAL_API_KEY set).
 * Gemini and Groq use REST endpoints; Mistral uses its SDK.
 * Set keys in backend/.env.
 */
let mistralClient = null;
let mistralModulePromise = null;

/** Providers that returned 401/403 — skipped for the rest of the process. */
const failedProviders = new Set();
let lastAuthFailureMessage = '';

const MODEL_FALLBACKS = [
  'mistral-small-latest',
  'mistral-medium-latest',
];

const GEMINI_MODEL_FALLBACKS = [
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
  'gemini-flash-latest',
];

const GROQ_MODEL_FALLBACKS = [
  'openai/gpt-oss-20b',
  'openai/gpt-oss-120b',
];

function getGeminiApiKey() {
  const key = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
  return key && key !== '...' ? key : '';
}

function getGroqApiKey() {
  const key = (process.env.GROQ_API_KEY || '').trim();
  return key && key !== '...' ? key : '';
}

function getMistralApiKey() {
  const key = (process.env.MISTRAL_API_KEY || '').trim();
  return key && key !== '...' ? key : '';
}

/** True when at least one provider key is configured and not failed. */
function getClient() {
  const geminiOk = !!getGeminiApiKey() && !failedProviders.has('gemini');
  const groqOk = !!getGroqApiKey() && !failedProviders.has('groq');
  const mistralOk = !!getMistralApiKey() && !failedProviders.has('mistral');
  if (!geminiOk && !groqOk && !mistralOk) return null;
  return { configured: true, gemini: geminiOk, groq: groqOk, mistral: mistralOk };
}

function loadMistralModule() {
  if (!mistralModulePromise) {
    mistralModulePromise = import('@mistralai/mistralai').catch((e) => {
      if (e.code === 'ERR_MODULE_NOT_FOUND' || e.code === 'MODULE_NOT_FOUND') return null;
      throw e;
    });
  }
  return mistralModulePromise;
}

async function getMistralClient() {
  const apiKey = (process.env.MISTRAL_API_KEY || '').trim();
  if (!apiKey || apiKey === '...') return null;
  if (mistralClient) return mistralClient;
  const mod = await loadMistralModule();
  if (!mod?.Mistral) return null;
  mistralClient = new mod.Mistral({ apiKey });
  return mistralClient;
}

const DEFAULT_TEMPERATURE = 0.2;

function normalizeHistory(history, maxTurns = 8) {
  if (!Array.isArray(history)) return [];
  return history
    .slice(-maxTurns)
    .map((turn) => {
      const rawRole = String(turn?.role || '').toLowerCase();
      const role = rawRole === 'assistant' || rawRole === 'bot' ? 'assistant' : 'user';
      const content = String(turn?.content ?? turn?.text ?? '').trim().slice(0, 1500);
      return content ? { role, content } : null;
    })
    .filter(Boolean);
}

const MAX_SYSTEM_PROMPT_CHARS = 95000;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const MAX_ATTEMPTS_PER_MODEL = 2;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function trimSystemPrompt(systemPrompt, maxChars = MAX_SYSTEM_PROMPT_CHARS) {
  const text = String(systemPrompt || '');
  if (text.length <= maxChars) return text;
  const notice =
    '\n\n[Note: some lower-priority reference sections were trimmed to fit model limits. Answer from the sections above.]';
  return text.slice(0, maxChars - notice.length) + notice;
}

function isRetryableError(err) {
  const status = err?.status ?? err?.statusCode;
  if (RETRYABLE_STATUSES.has(status)) return true;
  const msg = err?.message || String(err);
  return /rate limit|timeout|timed out|econnreset|socket hang up|503|429/i.test(msg);
}

function markAuthFailure(provider, message) {
  failedProviders.add(provider);
  lastAuthFailureMessage = message;
}

function parseRetryDelaySeconds(res, bodyText) {
  const header = parseFloat(res.headers.get('retry-after') || '');
  if (Number.isFinite(header)) return header;
  const m = String(bodyText || '').match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i)
    || String(bodyText || '').match(/retry(?:Delay|_after)?["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)s?/i);
  return m ? parseFloat(m[1]) : NaN;
}

async function callGemini(systemPrompt, userMessage, maxTokens, temperature, history) {
  const apiKey = getGeminiApiKey();
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set.');
  if (failedProviders.has('gemini')) throw new Error(lastAuthFailureMessage || 'Gemini auth failed.');
  const configuredModel = (process.env.GEMINI_MODEL || '').trim();
  const models = configuredModel
    ? [configuredModel, ...GEMINI_MODEL_FALLBACKS.filter((m) => m !== configuredModel)]
    : GEMINI_MODEL_FALLBACKS;
  // Leave headroom for Gemini 3's built-in reasoning tokens.
  const cappedMaxTokens = Math.min(Math.max(maxTokens * 2, 1024), 8192);
  const cappedTemperature = Math.max(0, Math.min(1, temperature));
  const safeSystemPrompt = trimSystemPrompt(systemPrompt);

  const toGeminiRole = (role) => (role === 'assistant' ? 'model' : 'user');
  const contents = [
    ...normalizeHistory(history).map((turn) => ({
      role: toGeminiRole(turn.role),
      parts: [{ text: turn.content }],
    })),
    { role: 'user', parts: [{ text: userMessage }] },
  ];

  let lastError = null;
  for (const model of models) {
    const body = {
      systemInstruction: { parts: [{ text: safeSystemPrompt }] },
      contents,
      generationConfig: {
        temperature: cappedTemperature,
        maxOutputTokens: cappedMaxTokens,
      },
    };
    // Gemini 3/4 Flash models think by default; use the lowest supported
    // thinking level so replies stay fast and short.
    if (/gemini-(?:3|4)/i.test(model) && !/pro/i.test(model)) {
      const supportsMinimal = /gemini-3\.(?:1|5|6)/i.test(model);
      body.generationConfig.thinkingConfig = { thinkingLevel: supportsMinimal ? 'minimal' : 'low' };
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const ac = new AbortController();
    const attemptTimer = setTimeout(() => ac.abort(), 15000);
    const send = () =>
      fetch(url, {
        method: 'POST',
        signal: ac.signal,
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(body),
      });

    try {
      let res = await send();
      if (res.status === 429) {
        const preview = await res.clone().text().catch(() => '');
        const waitSeconds = parseRetryDelaySeconds(res, preview);
        if (Number.isFinite(waitSeconds) && waitSeconds > 0 && waitSeconds <= 12) {
          await sleep(Math.ceil(waitSeconds * 1000) + 250);
          res = await send();
        }
      }
      if (!res.ok) {
        const text = await res.text();
        const err = new Error(`API error occurred: Status ${res.status}. Body: ${text}`);
        err.status = res.status;
        if (
          res.status === 401 ||
          res.status === 403 ||
          (res.status === 400 && /API_KEY_INVALID|API key not valid/i.test(text))
        ) {
          markAuthFailure(
            'gemini',
            'GEMINI_API_KEY was rejected. Replace it in backend/.env and restart the server.'
          );
        }
        const isModelError = res.status === 404 || /not_found|not found for API version|is not supported/i.test(text);
        if (isModelError && models.length > 1) {
          lastError = err;
          continue;
        }
        throw err;
      }
      const data = await res.json();
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const content = parts
        .filter((p) => !p?.thought)
        .map((p) => (typeof p?.text === 'string' ? p.text : ''))
        .join('');
      return content;
    } catch (err) {
      lastError = err;
      if (failedProviders.has('gemini')) throw err;
    } finally {
      clearTimeout(attemptTimer);
    }
  }
  throw lastError || new Error('Gemini request failed.');
}

async function callGroq(systemPrompt, userMessage, maxTokens, temperature, history) {
  const apiKey = getGroqApiKey();
  if (!apiKey) throw new Error('GROQ_API_KEY is not set.');
  if (failedProviders.has('groq')) throw new Error(lastAuthFailureMessage || 'Groq auth failed.');
  const configuredModel = (process.env.GROQ_MODEL || '').trim();
  const models = configuredModel ? [configuredModel] : GROQ_MODEL_FALLBACKS;
  const cappedMaxTokens = Math.min(Math.max(maxTokens, 256), 8192);
  const cappedTemperature = Math.max(0, Math.min(1, temperature));
  const safeSystemPrompt = trimSystemPrompt(systemPrompt, 22000);
  const messages = [
    { role: 'system', content: safeSystemPrompt },
    ...normalizeHistory(history),
    { role: 'user', content: userMessage },
  ];

  let lastError = null;
  for (const model of models) {
    const body = {
      model,
      messages,
      max_tokens: cappedMaxTokens,
      temperature: cappedTemperature,
    };
    if (/gpt-oss/i.test(model)) body.reasoning_effort = 'low';

    const send = () =>
      fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });

    try {
      let res = await send();
      if (res.status === 429) {
        // Honour Groq's short retry window when it is a few seconds.
        const retryHeader = parseFloat(res.headers.get('retry-after') || '');
        let waitSeconds = Number.isFinite(retryHeader) ? retryHeader : NaN;
        if (!Number.isFinite(waitSeconds)) {
          const preview = await res.clone().text().catch(() => '');
          const m = preview.match(/try again in\s+([\d.]+)\s*s/i);
          if (m) waitSeconds = parseFloat(m[1]);
        }
        if (Number.isFinite(waitSeconds) && waitSeconds > 0 && waitSeconds <= 12) {
          await sleep(Math.ceil(waitSeconds * 1000) + 250);
          res = await send();
        }
      }
      if (!res.ok) {
        const text = await res.text();
        const err = new Error(`API error occurred: Status ${res.status}. Body: ${text}`);
        err.status = res.status;
        if (res.status === 401 || res.status === 403) {
          markAuthFailure('groq', 'GROQ_API_KEY was rejected (401/403). Replace it in backend/.env and restart the server.');
          throw err;
        }
        const isModelError =
          res.status === 404 ||
          /model_not_found|does not exist|decommissioned|not supported/i.test(text);
        lastError = err;
        if (isModelError || res.status === 429) continue;
        throw err;
      }
      const data = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content === 'string' && content.trim()) return content;
      // Empty content (e.g. reasoning ate the token budget): try next model.
      lastError = new Error(`Groq model ${model} returned an empty reply.`);
    } catch (err) {
      lastError = err;
      if (failedProviders.has('groq')) throw err;
    }
  }
  throw lastError || new Error('Groq request failed.');
}

async function callMistralProvider(systemPrompt, userMessage, maxTokens, temperature, history) {
  const mistral = await getMistralClient();
  if (!mistral) throw new Error('MISTRAL_API_KEY is not set. Add it to backend/.env');
  if (failedProviders.has('mistral')) throw new Error(lastAuthFailureMessage || 'Mistral auth failed.');
  const models = process.env.MISTRAL_MODEL ? [process.env.MISTRAL_MODEL] : MODEL_FALLBACKS;
  const cappedMaxTokens = Math.min(Math.max(maxTokens, 256), 8192);
  const cappedTemperature = Math.max(0, Math.min(1, temperature));
  const safeSystemPrompt = trimSystemPrompt(systemPrompt);
  const messages = [
    { role: 'system', content: safeSystemPrompt },
    ...normalizeHistory(history),
    { role: 'user', content: userMessage },
  ];
  let lastError = null;
  for (const model of models) {
    for (let attempt = 0; attempt < MAX_ATTEMPTS_PER_MODEL; attempt++) {
      try {
        const result = await mistral.chat.complete({
          model,
          maxTokens: cappedMaxTokens,
          temperature: cappedTemperature,
          messages,
        });
        const content = result?.choices?.[0]?.message?.content;
        return typeof content === 'string' ? content : '';
      } catch (err) {
        lastError = err;
        const status = err?.status ?? err?.statusCode;
        const msg = err?.message || String(err);
        if (status === 401 || status === 403) {
          markAuthFailure('mistral', 'MISTRAL_API_KEY was rejected (401/403). Replace it in backend/.env and restart the server.');
          throw new Error(lastAuthFailureMessage);
        }
        if (status === 402) {
          // No API budget on this account: skip Mistral for the rest of the
          // process instead of retrying on every chat request.
          markAuthFailure('mistral', 'MISTRAL_API_KEY has no active subscription/budget (402).');
          throw new Error(lastAuthFailureMessage);
        }
        const is404 = status === 404 || /not_found|invalid_model|unknown_model/i.test(msg);
        if (is404 && models.length > 1) break;
        if (isRetryableError(err) && attempt + 1 < MAX_ATTEMPTS_PER_MODEL) {
          await sleep(800 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  }
  throw lastError;
}

/**
 * Try providers in priority order (Groq, then Mistral). Falls through on errors.
 */
async function callMistral(systemPrompt, userMessage, maxTokens = 2048, temperature = DEFAULT_TEMPERATURE, history = []) {
  const providers = [];
  if (getGeminiApiKey()) providers.push('gemini');
  if (getGroqApiKey()) providers.push('groq');
  if (getMistralApiKey()) providers.push('mistral');

  let lastError = null;
  for (const provider of providers) {
    if (failedProviders.has(provider)) continue;
    try {
      if (provider === 'gemini') {
        return await callGemini(systemPrompt, userMessage, maxTokens, temperature, history);
      }
      if (provider === 'groq') {
        return await callGroq(systemPrompt, userMessage, maxTokens, temperature, history);
      }
      return await callMistralProvider(systemPrompt, userMessage, maxTokens, temperature, history);
    } catch (err) {
      lastError = err;
      console.error(`AI provider ${provider} failed:`, err?.status ?? err?.statusCode ?? '', err?.message || String(err));
      const status = err?.status ?? err?.statusCode;
      // Only fail fast on auth errors; for rate limits / other errors, try the next provider.
      if (status !== 401 && status !== 403) {
        // continue to next provider
      }
    }
  }
  if (lastAuthFailureMessage && failedProviders.size === providers.length) {
    throw new Error(lastAuthFailureMessage);
  }
  throw lastError || new Error('No AI provider configured. Set GROQ_API_KEY or MISTRAL_API_KEY in backend/.env');
}

module.exports = { getClient, callMistral };
