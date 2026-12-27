import { z } from 'zod'
import { json } from './auth'

/**
 * One way to call an AI model, whichever provider has a key:
 *   1. Google Gemini (free tier)     GEMINI_API_KEY      model GEMINI_MODEL      (default gemini-flash-latest)
 *   2. OpenRouter (free models)      OPENROUTER_API_KEY  models OPENROUTER_MODEL (comma list, tried in order)
 *   3. Anthropic Claude (paid)       ANTHROPIC_API_KEY   model ANTHROPIC_MODEL   (default claude-opus-5-5)
 * Providers are tried in that order (or AI_PROVIDERS, e.g. "openrouter,gemini"). A rate limit, outage or an
 * unreadable answer moves on to the next one, so the free tiers back each other up.
 * Plain fetch, no SDKs: keys stay in the Worker and the bundle stays small.
 *
 * A second copy of the app can have no keys of its own: its SHARED_AI service binding points at the main Worker's
 * AiGateway (worker/gateway.ts), which makes the call with its own free keys and sends back only the answer.
 */

export interface AiEnv {
  GEMINI_API_KEY?: string
  GEMINI_MODEL?: string
  OPENROUTER_API_KEY?: string
  OPENROUTER_MODEL?: string
  ANTHROPIC_API_KEY?: string
  ANTHROPIC_MODEL?: string
  AI_PROVIDERS?: string
  SHARED_AI?: SharedAi
}

export type Part = { type: 'text'; text: string } | { type: 'image'; data: string } // data: base64 JPEG
export interface Turn {
  role: 'user' | 'assistant'
  content: string | Part[]
}
export interface AiRequest {
  system?: string[]
  messages: Turn[]
  maxTokens?: number
  json?: boolean
  /** A big job (wine list, a batch of wines) that honestly takes a while. */
  slow?: boolean
}
export interface AiAnswer {
  text: string
  truncated: boolean
  provider: ProviderId
  /** The model that actually answered (Gemini's backup, OpenRouter's pick from its list). */
  model?: string
}

export type ProviderId = 'gemini' | 'openrouter' | 'anthropic'
export const PROVIDER_NAMES: Record<ProviderId, string> = { gemini: 'Google Gemini', openrouter: 'OpenRouter', anthropic: 'Anthropic Claude' }

/** An answer we can show the user: status + message. */
export class AiError extends Error {
  constructor(
    public status: number,
    message: string,
    /** A 429 for the day, not the minute: waiting a minute won't help. */
    public daily = false,
  ) {
    super(message)
  }
}

/** What crosses the binding. Errors travel as data: a thrown AiError would lose its status on the way. */
export type GatewayReply = { ok: true; answer: AiAnswer } | { ok: false; noKey: true } | { ok: false; noKey?: false; status: number; message: string; daily: boolean }
export interface SharedAi {
  generate(provider: ProviderId, req: AiRequest): Promise<GatewayReply>
}

/** Only the free providers are lent out: the other copy must never spend money on the paid one. */
const LENT: ProviderId[] = ['gemini', 'openrouter']

/** The lender has no key for this provider: skip it without hiding what the others said. */
class NoKey extends Error {}

interface Provider {
  id: ProviderId
  call(req: AiRequest): Promise<AiAnswer>
}

const TIMEOUT = 60_000
/** The main Gemini model can hang for minutes when it is overloaded: give up on it sooner and ask the backup. */
const MAIN_MODEL_TIMEOUT = 20_000
/** Big jobs and several photos honestly take longer. */
const MAIN_MODEL_TIMEOUT_SLOW = 45_000
const BACKUP_TIMEOUT = 40_000
/** Don't move on to another provider once this much time has gone: the owner is waiting at the table. */
const GIVE_UP_AFTER = 90_000

/**
 * A key as pasted into `wrangler secret put`: tolerate surrounding spaces or quotes, a pasted
 * "NAME=" prefix (easy to do when copying from a .dev.vars line) and invisible characters from the terminal.
 */
export function cleanKey(raw: string | undefined) {
  const k = (raw ?? '')
    // Terminals can store a paste with bracketed-paste markers (ESC[200~ … ESC[201~) or a literal ^V.
    // oxlint-disable-next-line no-control-regex -- deliberately matching the ESC of paste markers
    .replace(/\x1b\[20[01]~/g, '')
    // API keys are printable ASCII: drop control characters, invisible Unicode and spaces. A header with
    // any of those is rejected before it leaves Cloudflare (an empty 400 for every provider).
    .replace(/[^\x21-\x7e]/g, '')
    .replace(/^[A-Z_]+=/, '')
    .replace(/^["']|["']$/g, '')
  return k || undefined
}

/** The providers that have a key, in the order they'll be tried. */
export function providers(env: AiEnv): Provider[] {
  const [g, o, a] = [cleanKey(env.GEMINI_API_KEY), cleanKey(env.OPENROUTER_API_KEY), cleanKey(env.ANTHROPIC_API_KEY)]
  const all: Record<ProviderId, Provider | null> = {
    gemini: g ? gemini(g, env.GEMINI_MODEL || 'gemini-flash-latest') : null,
    openrouter: o ? openrouter(o, env.OPENROUTER_MODEL || OPENROUTER_MODELS) : null,
    anthropic: a ? anthropic(a, env.ANTHROPIC_MODEL || 'claude-opus-5-5') : null,
  }
  const order = (env.AI_PROVIDERS || 'gemini,openrouter,anthropic').split(',').map((s) => s.trim()) as ProviderId[]
  const own = order.map((id) => all[id]).filter((p): p is Provider => !!p)
  const shared = env.SHARED_AI
  if (own.length || !shared) return own
  return order.filter((id) => LENT.includes(id)).map((id) => borrowed(shared, id))
}

function borrowed(shared: SharedAi, id: ProviderId): Provider {
  return {
    id,
    async call(req) {
      const reply = await shared.generate(id, req)
      if (reply.ok) return reply.answer
      if (reply.noKey) throw new NoKey()
      throw new AiError(reply.status, reply.message, reply.daily)
    },
  }
}

/** The lending side (AiGateway): one call to one free provider with this Worker's key. Nothing else is reachable. */
export async function callForGateway(env: AiEnv, id: ProviderId, req: AiRequest): Promise<GatewayReply> {
  const provider = LENT.includes(id) ? providers({ ...env, SHARED_AI: undefined }).find((p) => p.id === id) : undefined
  if (!provider) return { ok: false, noKey: true }
  try {
    return { ok: true, answer: await provider.call(req) }
  } catch (e) {
    const err = toAiError(e)
    console.warn(`AI ${id} (shared) failed: ${err.status} ${err.message}`)
    return { ok: false, status: err.status, message: err.message, daily: err.daily }
  }
}

/** Name of the first provider that will be used, or null when AI is off. */
export function aiProvider(env: AiEnv): string | null {
  const first = providers(env)[0]
  return first ? PROVIDER_NAMES[first.id] : null
}

export const NO_AI = 'AI features need a free key on the server: GEMINI_API_KEY (aistudio.google.com) or OPENROUTER_API_KEY (openrouter.ai).'
export const EMPTY_KEY =
  'An AI key is saved on the server but it is empty — the paste did not go through (in a Windows terminal, Ctrl+V types an invisible character instead). Add the key again in the Cloudflare dashboard: Workers & Pages → miovino → Settings → Variables and Secrets.'

/** A key secret exists but holds no usable characters (e.g. only a ^V from a failed paste). */
function onlyEmptyKeys(env: AiEnv) {
  return [env.GEMINI_API_KEY, env.OPENROUTER_API_KEY, env.ANTHROPIC_API_KEY].some((raw) => raw != null && raw !== '' && !cleanKey(raw))
}
const noAi = (env: AiEnv) => new AiError(501, onlyEmptyKeys(env) ? EMPTY_KEY : NO_AI)

/** Free text (chat). Tries each provider until one answers. */
export async function generateText(env: AiEnv, req: AiRequest): Promise<AiAnswer> {
  const list = providers(env)
  if (!list.length) throw noAi(env)
  let last: AiError | undefined
  const started = Date.now()
  for (const p of list) {
    if (last && Date.now() - started > GIVE_UP_AFTER) break
    try {
      const answer = await p.call(req)
      if (answer.text.trim()) return answer
      last = new AiError(502, 'No answer came back. Try again.')
    } catch (e) {
      if (e instanceof NoKey) continue
      last = toAiError(e)
      console.warn(`AI ${p.id} failed: ${last.status} ${last.message}`)
    }
  }
  throw last ?? noAi(env)
}

/** A JSON answer checked against `schema`. An answer that doesn't fit counts as a failure and the next provider is tried. */
export async function generateJson<S extends z.ZodType>(env: AiEnv, req: AiRequest, schema: S): Promise<z.infer<S> & {}> {
  return (await generateJsonFrom(env, req, schema)).data
}

/** generateJson, plus who answered, e.g. "Google Gemini (gemini-flash-lite-latest)". */
export async function generateJsonFrom<S extends z.ZodType>(env: AiEnv, req: AiRequest, schema: S): Promise<{ data: z.infer<S> & {}; by: string }> {
  const list = providers(env)
  if (!list.length) throw noAi(env)
  const withSchema = { ...req, json: true, messages: appendText(req.messages, jsonInstructions(schema)) }
  let last: AiError | undefined
  const started = Date.now()
  for (const p of list) {
    if (last && Date.now() - started > GIVE_UP_AFTER) break
    try {
      const answer = await p.call(withSchema)
      const parsed = schema.safeParse(parseJson(answer.text))
      if (parsed.success) return { data: parsed.data as z.infer<S> & {}, by: `${PROVIDER_NAMES[answer.provider]}${answer.model ? ` (${answer.model})` : ''}` }
      last = new AiError(502, 'The AI answer was incomplete. Try again.')
      console.warn(`AI ${p.id} returned JSON that doesn't fit: ${parsed.error.message.slice(0, 300)}`)
    } catch (e) {
      if (e instanceof NoKey) continue
      last = toAiError(e)
      console.warn(`AI ${p.id} failed: ${last.status} ${last.message}`)
    }
  }
  throw last ?? noAi(env)
}

export const MINUTE_LIMIT = 'The free AI is busy (its per-minute limit). Try again in a minute.'
export const DAILY_LIMIT = 'The free AI’s allowance for today is used up. It resets overnight — try again tomorrow morning.'

/** Turns an AiError (or anything else) into the JSON error response the app shows. */
export function aiErrorResponse(e: unknown) {
  if (e instanceof AiError) return json({ error: e.message, ...(e.daily ? { daily: true } : {}) }, e.status)
  throw e
}

export function jsonInstructions(schema: z.ZodType) {
  return `Reply with only one JSON object, no markdown fences, no text before or after it. It must match this JSON Schema (use null where a field is unknown):\n${JSON.stringify(z.toJSONSchema(schema))}`
}

/** Pulls the JSON object out of a model's reply, tolerating ```json fences or stray text around it. */
export function parseJson(text: string): unknown {
  const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  try {
    return JSON.parse(t)
  } catch {
    const start = t.indexOf('{')
    const end = t.lastIndexOf('}')
    if (start < 0 || end <= start) return undefined
    try {
      return JSON.parse(t.slice(start, end + 1))
    } catch {
      return undefined
    }
  }
}

function appendText(messages: Turn[], text: string): Turn[] {
  const last = messages.at(-1)!
  const parts: Part[] = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : last.content
  return [...messages.slice(0, -1), { role: last.role, content: [...parts, { type: 'text', text }] }]
}

const partsOf = (c: string | Part[]): Part[] => (typeof c === 'string' ? [{ type: 'text', text: c }] : c)

function toAiError(e: unknown): AiError {
  if (e instanceof AiError) return e
  if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) return new AiError(504, 'The AI took too long to answer. Try again.')
  return new AiError(502, `AI error: ${(e as Error)?.message ?? e}`)
}

/** Maps an HTTP failure from any provider to a message for the owner. */
async function httpError(provider: ProviderId, res: Response): Promise<AiError> {
  const body = await res.text().catch((e: Error) => `(body unreadable: ${e.message})`)
  // Diagnostics for the logs (never includes the key): what exactly did the provider send back?
  console.warn(`AI ${provider} HTTP ${res.status} type=${res.headers.get('content-type')} len=${body.length} server=${res.headers.get('server')} body=${body.slice(0, 500).replace(/\s+/g, ' ')}`)
  const detail = body.slice(0, 300)
  const name = PROVIDER_NAMES[provider]
  // Google names the quota it hit (e.g. "GenerateRequestsPerDayPerProjectPerModel-FreeTier"); OpenRouter says "free-models-per-day".
  if (res.status === 429 && /per.?day|daily/i.test(body)) return new AiError(429, DAILY_LIMIT, true)
  if (res.status === 429) return new AiError(429, MINUTE_LIMIT)
  if (res.status === 401 || res.status === 403) return new AiError(502, `The server's ${name} key was rejected.`)
  // Google answers a bad key, or a region without the free tier, with 400 + a message: show it plainly.
  const reason = (() => {
    try {
      return (JSON.parse(body) as { error?: { message?: string } }).error?.message
    } catch {
      return undefined
    }
  })()
  if (res.status === 400 && /api key/i.test(reason ?? detail)) return new AiError(502, `The server's ${name} key was rejected — set it again with: npx wrangler secret put ${provider === 'gemini' ? 'GEMINI_API_KEY' : provider === 'openrouter' ? 'OPENROUTER_API_KEY' : 'ANTHROPIC_API_KEY'}`)
  if (reason) return new AiError(502, `${name} error ${res.status}: ${reason.slice(0, 200)}`)
  return new AiError(502, `${name} error ${res.status}${detail ? `: ${detail}` : ''}`)
}

// When the main model is overloaded (503, or no answer), rate-limited (429) or gone (404), try Google's lighter model before
// leaving Gemini: it usually has room, and is much quicker than falling back to another provider.
export const GEMINI_BACKUP_MODEL = 'gemini-flash-lite-latest'
const GEMINI_RETRY = new Set([404, 429, 503])

// ——— Google Gemini (native API: JSON mode guarantees parseable output) ———
function gemini(key: string, model: string): Provider {
  return {
    id: 'gemini',
    async call(req) {
      let res: Response | undefined
      let used = model
      const models = [...new Set([model, GEMINI_BACKUP_MODEL])]
      const images = req.messages.flatMap((m) => partsOf(m.content)).filter((p) => p.type === 'image').length
      const mainTimeout = req.slow || images > 1 ? MAIN_MODEL_TIMEOUT_SLOW : MAIN_MODEL_TIMEOUT
      for (const [i, m] of models.entries()) {
        used = m
        const another = i < models.length - 1
        try {
          res = await geminiFetch(key, m, req, models.length === 1 ? TIMEOUT : another ? mainTimeout : BACKUP_TIMEOUT)
        } catch (e) {
          if (!another || toAiError(e).status !== 504) throw e
          console.warn(`AI gemini ${m} did not answer in time; trying the next Gemini model`)
          continue
        }
        if (res.ok || !GEMINI_RETRY.has(res.status)) break
        console.warn(`AI gemini ${m} answered ${res.status}; trying the next Gemini model`)
      }
      if (!res!.ok) throw await httpError('gemini', res!)
      const body = (await res!.json()) as {
        candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[]
        promptFeedback?: { blockReason?: string }
      }
      const c = body.candidates?.[0]
      if (body.promptFeedback?.blockReason || c?.finishReason === 'SAFETY' || c?.finishReason === 'PROHIBITED_CONTENT') throw new AiError(422, 'The AI declined this request. Try another photo or rephrase.')
      const text = (c?.content?.parts ?? []).filter((p) => !p.thought && p.text).map((p) => p.text).join('')
      return { text, truncated: c?.finishReason === 'MAX_TOKENS', provider: 'gemini', model: used }
    },
  }
}

function geminiFetch(key: string, model: string, req: AiRequest, timeout: number) {
  return fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    signal: AbortSignal.timeout(timeout),
    body: JSON.stringify({
      ...(req.system?.length ? { systemInstruction: { parts: req.system.map((text) => ({ text })) } } : {}),
      contents: req.messages.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: partsOf(m.content).map((p) => (p.type === 'text' ? { text: p.text } : { inlineData: { mimeType: 'image/jpeg', data: p.data } })),
      })),
      generationConfig: { maxOutputTokens: req.maxTokens ?? 8192, ...(req.json ? { responseMimeType: 'application/json' } : {}) },
    }),
  })
}

// ——— OpenRouter (OpenAI-compatible) ———
// Named free chat models that read images, tried in order by OpenRouter itself ("models" fallback list).
// Not "openrouter/free": that router can pick a safety-classifier model, which answers "User safety: safe"
// instead of the question.
export const OPENROUTER_MODELS = 'google/gemma-4-31b-it:free,nvidia/nemotron-3.5-super-vl:free,google/gemma-4-26b-a4b-it:free'

/** A safety classifier's verdict instead of an answer (e.g. "User Safety: safe\nResponse Safety: safe"). */
export function isSafetyVerdict(text: string) {
  return /^\s*(user|response|prompt)[ _-]?safety\s*:/im.test(text) && text.length < 300
}

function openrouter(key: string, modelList: string): Provider {
  const models = modelList.split(',').map((m) => m.trim()).filter(Boolean).slice(0, 3)
  const model = models[0]
  return {
    id: 'openrouter',
    async call(req) {
      const messages = [
        ...(req.system?.length ? [{ role: 'system', content: req.system.join('\n\n') }] : []),
        ...req.messages.map((m) => ({
          role: m.role,
          content: typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? { type: 'text', text: p.text } : { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${p.data}` } })),
        })),
      ]
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'x-title': 'MioVino' },
        signal: AbortSignal.timeout(TIMEOUT),
        body: JSON.stringify({ model, ...(models.length > 1 ? { models } : {}), messages, max_tokens: req.maxTokens ?? 8192 }),
      })
      if (!res.ok) throw await httpError('openrouter', res)
      const body = (await res.json()) as { model?: string; choices?: { message?: { content?: string | null }; finish_reason?: string }[]; error?: { message?: string; code?: number } }
      // OpenRouter can answer 200 with an error from the upstream model.
      if (body.error) throw new AiError(body.error.code === 429 ? 429 : 502, `OpenRouter: ${body.error.message ?? 'error'}`)
      const choice = body.choices?.[0]
      const text = choice?.message?.content ?? ''
      if (isSafetyVerdict(text)) throw new AiError(502, 'OpenRouter sent a safety check instead of an answer.')
      return { text, truncated: choice?.finish_reason === 'length', provider: 'openrouter', model: body.model }
    },
  }
}

// ——— Anthropic Claude (paid; used only when its key is set) ———
function anthropic(key: string, model: string): Provider {
  return {
    id: 'anthropic',
    async call(req) {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
        signal: AbortSignal.timeout(TIMEOUT),
        body: JSON.stringify({
          model,
          max_tokens: req.maxTokens ?? 8192,
          ...(req.system?.length ? { system: req.system.map((text) => ({ type: 'text', text })) } : {}),
          messages: req.messages.map((m) => ({
            role: m.role,
            content: partsOf(m.content).map((p) => (p.type === 'text' ? { type: 'text', text: p.text } : { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: p.data } })),
          })),
        }),
      })
      if (!res.ok) throw await httpError('anthropic', res)
      const body = (await res.json()) as { content?: { type: string; text?: string }[]; stop_reason?: string }
      if (body.stop_reason === 'refusal') throw new AiError(422, 'The AI declined this request. Try another photo or rephrase.')
      const text = (body.content ?? []).flatMap((b) => (b.type === 'text' && b.text ? [b.text] : [])).join('\n')
      return { text, truncated: body.stop_reason === 'max_tokens', provider: 'anthropic' }
    },
  }
}
