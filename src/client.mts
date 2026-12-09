import { readFileSync } from 'node:fs'

export const DEFAULT_API_BASE = 'https://www.plainscribe.com/api/v1'
export const API_KEYS_URL = 'https://www.plainscribe.com/profile/api-keys'

export const VERSION: string = (() => {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    return String(JSON.parse(raw).version || '0.0.0')
  } catch {
    return '0.0.0'
  }
})()

const USER_AGENT = `plainscribe-mcp/${VERSION}`

function apiKey(): string {
  return (process.env.PLAINSCRIBE_API_KEY || '').trim()
}

function apiBase(): string {
  return (process.env.PLAINSCRIBE_API_BASE || DEFAULT_API_BASE).trim().replace(/\/+$/, '')
}

/** Removes the API key from any text before it leaves this process. */
export function redact(text: string): string {
  const key = apiKey()
  return key ? text.split(key).join('[redacted]') : text
}

export class PlainScribeError extends Error {
  status: number
  code: string
  requestId: string | null
  retryAfterSeconds: number | null

  constructor(args: {
    status: number
    code: string
    message: string
    requestId?: string | null
    retryAfterSeconds?: number | null
  }) {
    super(args.message)
    this.name = 'PlainScribeError'
    this.status = args.status
    this.code = args.code
    this.requestId = args.requestId ?? null
    this.retryAfterSeconds = args.retryAfterSeconds ?? null
  }
}

export class MissingKeyError extends Error {
  constructor() {
    super(
      `PLAINSCRIBE_API_KEY is not set. Create a key at ${API_KEYS_URL} and add it to this MCP server's environment as PLAINSCRIBE_API_KEY, then restart the server.`,
    )
    this.name = 'MissingKeyError'
  }
}

export type RequestOptions = {
  query?: Record<string, string | number | undefined>
  body?: unknown
  idempotencyKey?: string
  timeoutMs?: number
  /** Return the response body as text instead of parsed JSON. */
  asText?: boolean
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function buildUrl(path: string, query?: RequestOptions['query']): string {
  const url = new URL(apiBase() + path)
  for (const [name, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== '') url.searchParams.set(name, String(value))
  }
  return url.toString()
}

async function toError(response: Response): Promise<PlainScribeError> {
  const text = await response.text().catch(() => '')
  let code = `http_${response.status}`
  let message = text.slice(0, 500) || response.statusText || 'Request failed.'
  let requestId: string | null = null
  try {
    const parsed = JSON.parse(text)
    if (parsed?.error) {
      code = String(parsed.error.code || code)
      message = String(parsed.error.message || message)
      requestId = parsed.error.request_id ? String(parsed.error.request_id) : null
    }
  } catch {
    // Not JSON. Keep the raw text.
  }
  const retryAfter = Number(response.headers.get('retry-after'))
  return new PlainScribeError({
    status: response.status,
    code,
    message,
    requestId,
    retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null,
  })
}

/**
 * One API call. A lost response is retried with the same Idempotency-Key and
 * the same body, which is what the API asks for. Calls without a key are only
 * retried when they are GETs.
 */
export async function api<T = any>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const key = apiKey()
  if (!key) throw new MissingKeyError()

  const url = buildUrl(path, options.query)
  const body = options.body === undefined ? undefined : JSON.stringify(options.body)
  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    'User-Agent': USER_AGENT,
    Accept: options.asText ? '*/*' : 'application/json',
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey

  const canRetryLostResponse = method === 'GET' || Boolean(options.idempotencyKey)
  const networkDelays = canRetryLostResponse ? [1000, 3000] : []
  let rateLimitRetried = false

  for (let attempt = 0; ; attempt++) {
    let response: Response
    try {
      response = await fetch(url, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
      })
    } catch (error) {
      if (attempt < networkDelays.length) {
        await sleep(networkDelays[attempt])
        continue
      }
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`Could not reach PlainScribe (${redact(reason)}).`)
    }

    if (response.ok) {
      if (response.status === 204) return undefined as T
      return (options.asText ? await response.text() : await response.json()) as T
    }

    const failure = await toError(response)
    const wait = failure.retryAfterSeconds
    if (response.status === 429 && !rateLimitRetried && wait !== null && wait <= 15) {
      rateLimitRetried = true
      await sleep(wait * 1000)
      continue
    }
    throw failure
  }
}

/** Plain words for the model and the person reading the tool result. */
export function describeError(error: unknown): string {
  if (error instanceof MissingKeyError) return error.message
  if (error instanceof PlainScribeError) {
    const parts = [`PlainScribe API error ${error.status} (${error.code}): ${error.message}`]
    if (error.status === 401) {
      parts.push(`Check the PLAINSCRIBE_API_KEY value. Keys are managed at ${API_KEYS_URL}.`)
    } else if (error.status === 402) {
      parts.push('The account needs more credits. Do not retry until the user has added credits.')
    } else if (error.status === 429) {
      parts.push(
        error.retryAfterSeconds
          ? `Rate limited. Wait ${error.retryAfterSeconds} seconds before trying again.`
          : 'Rate limited. Wait before trying again.',
      )
    }
    if (error.requestId) parts.push(`Request id: ${error.requestId}`)
    return redact(parts.join(' '))
  }
  return redact(error instanceof Error ? error.message : String(error))
}
