#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { API_KEYS_URL, PlainScribeError, VERSION, api, describeError, redact } from './client.mjs'
import { expandPath, uploadLocalFile } from './upload.mjs'

const MAX_INLINE_CHARS = 100_000
const POLL_MS = 5000
const LONG_CALL_MS = 310_000

const SPEND_NOTE =
  'This spends PlainScribe credits, charged by the length of the media. Confirm with the user before calling it unless they have plainly asked for this media to be transcribed. get_credits shows the balance and the price.'

type Extra = {
  signal: AbortSignal
  _meta?: { progressToken?: string | number }
  sendNotification: (notification: any) => Promise<void>
}

type Job = {
  id: string
  status: 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled' | 'expired' | 'deleted'
  source: string
  file_name: string
  mode: string
  language?: string | null
  duration_seconds?: number | null
  credit_cost?: number | null
  error?: { code: string; message: string } | null
  created_at: string
  completed_at?: string | null
  expires_at: string
  metadata?: Record<string, string>
  text?: string | null
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function reply(value: unknown) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  return { content: [{ type: 'text' as const, text: redact(text) }] }
}

/** Runs a tool body and turns any failure into a plain tool error. */
function run<Args>(body: (args: Args, extra: Extra) => Promise<unknown>) {
  return async (args: Args, extra: any) => {
    try {
      return reply(await body(args, extra as Extra))
    } catch (error) {
      return { content: [{ type: 'text' as const, text: describeError(error) }], isError: true }
    }
  }
}

/** Sends progress only when the client asked for it. Progress keeps long calls alive. */
function progress(extra: Extra) {
  const token = extra._meta?.progressToken
  let step = 0
  return (message: string) => {
    if (token === undefined) return
    step += 1
    extra
      .sendNotification({
        method: 'notifications/progress',
        params: { progressToken: token, progress: step, message },
      })
      .catch(() => {})
  }
}

function clip(text: string) {
  if (text.length <= MAX_INLINE_CHARS) return { text, truncated: false }
  return { text: text.slice(0, MAX_INLINE_CHARS), truncated: true }
}

function isRunning(job: Job) {
  return job.status === 'pending' || job.status === 'processing'
}

function presentJob(job: Job) {
  const out: Record<string, unknown> = {
    id: job.id,
    status: job.status,
    source: job.source,
    file_name: job.file_name,
    language: job.language ?? null,
    duration_seconds: job.duration_seconds ?? null,
    credit_cost: job.credit_cost ?? null,
    error: job.error ?? null,
    created_at: job.created_at,
    completed_at: job.completed_at ?? null,
    expires_at: job.expires_at,
  }
  if (job.metadata && Object.keys(job.metadata).length) out.metadata = job.metadata
  if (typeof job.text === 'string') {
    const clipped = clip(job.text)
    out.text = clipped.text
    if (clipped.truncated) {
      out.text_truncated = `Only the first ${MAX_INLINE_CHARS} characters are shown. Use get_result with save_path to get the whole transcript.`
    }
  }
  if (isRunning(job)) {
    out.next_step = 'Still working. Call get_transcription with this id in a few seconds.'
  } else if (job.status === 'completed') {
    out.next_step =
      'Done. Use get_result for other formats (srt, vtt, md, csv, json) or to save to a file, translate for another language, summarize for a summary.'
  } else if (job.status === 'failed') {
    out.next_step = 'The job failed. Read error.code and error.message before trying again.'
  }
  return out
}

async function startJob(body: Record<string, unknown>) {
  return api<Job>('POST', '/transcriptions', { idempotencyKey: randomUUID(), body })
}

async function waitForJob(job: Job, waitSeconds: number, extra: Extra) {
  const report = progress(extra)
  const deadline = Date.now() + waitSeconds * 1000
  let current = job
  while (isRunning(current) && Date.now() + POLL_MS <= deadline && !extra.signal.aborted) {
    await sleep(POLL_MS)
    current = await api<Job>('GET', `/transcriptions/${current.id}`)
    report(`Transcription ${current.status}`)
  }
  if (current.status === 'completed') {
    current = await api<Job>('GET', `/transcriptions/${current.id}`, { query: { include: 'text' } })
  }
  return current
}

// A translation or summary runs inside one long request. A repeated tool call
// while it is still running joins that request instead of starting another.
const inFlight = new Map<string, Promise<any>>()
function once<T>(key: string, start: () => Promise<T>): Promise<T> {
  const existing = inFlight.get(key)
  if (existing) return existing
  const promise = start().finally(() => inFlight.delete(key))
  inFlight.set(key, promise)
  return promise
}

async function withHeartbeat<T>(extra: Extra, message: string, work: Promise<T>): Promise<T> {
  const report = progress(extra)
  const timer = setInterval(() => report(message), 10_000)
  try {
    return await work
  } finally {
    clearInterval(timer)
  }
}

const idSchema = z
  .string()
  .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, 'Must be a transcription id (a UUID).')
  .describe('Transcription id, as returned by a transcribe tool or list_transcriptions.')

const spokenLanguageSchema = z
  .string()
  .regex(/^[a-zA-Z0-9-]{1,12}$/)
  .optional()
  .describe('Spoken language code such as "en", "es" or "ja". Leave it out to detect the language.')

const waitSchema = z
  .number()
  .int()
  .min(0)
  .max(240)
  .optional()
  .describe(
    'How many seconds to wait for the job to finish before returning. Default 30. Use 0 to return at once. A job that is not done in time is still running: check it with get_transcription.',
  )

const formatSchema = z.enum(['json', 'txt', 'md', 'csv', 'srt', 'vtt'])

const server = new McpServer(
  { name: 'plainscribe', title: 'PlainScribe', version: VERSION },
  {
    instructions: [
      'PlainScribe turns audio and video into text. Use transcribe_file for a recording on this computer, transcribe_url for a direct link to a media file, and transcribe_youtube for a YouTube link.',
      'Starting a transcription spends credits. Confirm with the user first unless they have plainly asked for it. Translations and summaries of a finished transcript cost nothing.',
      'A transcribe tool returns the transcript text when the job finishes within wait_seconds. Otherwise poll get_transcription, then call get_result.',
      `The server needs a PlainScribe API key in the PLAINSCRIBE_API_KEY environment variable. Keys are created at ${API_KEYS_URL}.`,
    ].join(' '),
  },
)

server.registerTool(
  'transcribe_file',
  {
    title: 'Transcribe a local file',
    description: `Upload an audio or video file from this computer to PlainScribe and start a transcription. Takes files up to 1GB: mp3, wav, m4a, mp4, mov, mkv, webm, flac, ogg, opus, aac and other common formats. Returns the job, and the transcript text if it finishes within wait_seconds. ${SPEND_NOTE}`,
    inputSchema: {
      path: z.string().min(1).describe('Path to the file on this computer. Absolute, or starting with ~.'),
      language: spokenLanguageSchema,
      wait_seconds: waitSchema,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  run(async (args: { path: string; language?: string; wait_seconds?: number }, extra) => {
    const report = progress(extra)
    let lastReport = 0
    const uploaded = await uploadLocalFile(args.path, {
      signal: extra.signal,
      onProgress: (sent, total) => {
        if (Date.now() - lastReport < 2000) return
        lastReport = Date.now()
        report(`Uploading ${Math.round((sent / total) * 100)}%`)
      },
    })
    report('Upload finished, starting transcription')
    const job = await startJob({
      source: { type: 'upload', upload_id: uploaded.uploadId },
      ...(args.language ? { language: args.language } : {}),
    })
    return presentJob(await waitForJob(job, args.wait_seconds ?? 30, extra))
  }),
)

server.registerTool(
  'transcribe_url',
  {
    title: 'Transcribe a file at a URL',
    description: `Start a transcription of an audio or video file at a public https URL. PlainScribe downloads the file itself (up to 1GB), so the URL must return the media file, not a web page or a drive share page. Only pass a URL the user gave or approved. A link that cannot be read ends as a failed job and costs nothing. ${SPEND_NOTE}`,
    inputSchema: {
      url: z.string().url().max(2048).describe('Public https URL that returns the media file.'),
      file_name: z
        .string()
        .min(1)
        .max(255)
        .optional()
        .describe('Name for the transcription. Set it with the right extension when the URL has none, for example "interview.mp3".'),
      language: spokenLanguageSchema,
      wait_seconds: waitSchema,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  run(async (args: { url: string; file_name?: string; language?: string; wait_seconds?: number }, extra) => {
    const job = await startJob({
      source: { type: 'url', url: args.url, ...(args.file_name ? { file_name: args.file_name } : {}) },
      ...(args.language ? { language: args.language } : {}),
    })
    return presentJob(await waitForJob(job, args.wait_seconds ?? 30, extra))
  }),
)

server.registerTool(
  'transcribe_youtube',
  {
    title: 'Transcribe a YouTube video',
    description: `Start a transcription of a YouTube video from its URL. Returns the job, and the transcript text if it finishes within wait_seconds. ${SPEND_NOTE}`,
    inputSchema: {
      url: z.string().url().max(2048).describe('YouTube video URL, for example https://www.youtube.com/watch?v=VIDEO_ID.'),
      language: spokenLanguageSchema,
      wait_seconds: waitSchema,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  run(async (args: { url: string; language?: string; wait_seconds?: number }, extra) => {
    const job = await startJob({
      source: { type: 'youtube', url: args.url, language: args.language || 'auto' },
      mode: 'transcription',
    })
    return presentJob(await waitForJob(job, args.wait_seconds ?? 30, extra))
  }),
)

server.registerTool(
  'get_transcription',
  {
    title: 'Get transcription status',
    description:
      'Check a transcription job: status (pending, processing, completed, failed), length, credit cost and any error. Set include_text to also get the plain transcript once the job is completed. Free.',
    inputSchema: {
      id: idSchema,
      include_text: z.boolean().optional().describe('Also return the plain transcript text. Default false.'),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  run(async (args: { id: string; include_text?: boolean }) => {
    const job = await api<Job>('GET', `/transcriptions/${args.id}`, {
      query: { include: args.include_text ? 'text' : undefined },
    })
    return presentJob(job)
  }),
)

server.registerTool(
  'get_result',
  {
    title: 'Get a transcript',
    description:
      'Get a finished transcript in a chosen format: txt (plain text, the default), md, srt or vtt subtitles, csv, or json with timed segments. Set translation_language to get a translation made with the translate tool instead of the original. Set save_path to write the result to a file on this computer instead of returning all of it. Free.',
    inputSchema: {
      id: idSchema,
      format: formatSchema.optional().describe('Result format. Default txt.'),
      translation_language: z
        .string()
        .regex(/^[a-z0-9-]{1,12}$/)
        .optional()
        .describe('Language code of an existing translation, for example "es". Leave it out for the original transcript.'),
      save_path: z
        .string()
        .min(1)
        .optional()
        .describe('File path to write the result to. Absolute, or starting with ~. Only use a path the user asked for or approved.'),
      overwrite: z.boolean().optional().describe('Replace the file at save_path if it already exists. Default false.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  run(
    async (args: {
      id: string
      format?: z.infer<typeof formatSchema>
      translation_language?: string
      save_path?: string
      overwrite?: boolean
    }) => {
      const format = args.format ?? 'txt'
      const route = args.translation_language
        ? `/transcriptions/${args.id}/translations/${args.translation_language}`
        : `/transcriptions/${args.id}/result`

      let target: string | null = null
      if (args.save_path) {
        target = expandPath(args.save_path)
        const existing = await stat(target).catch(() => null)
        if (existing?.isDirectory()) {
          throw new Error(`${target} is a folder. Give a file path, for example ${path.join(target, `transcript.${format}`)}.`)
        }
        if (existing && !args.overwrite) {
          throw new Error(`${target} already exists. Pick another path, or set overwrite to true if the user agrees.`)
        }
      }

      let body: string
      try {
        body = await api<string>('GET', route, { query: { format }, asText: true })
      } catch (error) {
        if (error instanceof PlainScribeError && error.status === 409) {
          throw new Error('The transcription is not finished yet. Check it with get_transcription and call get_result once its status is completed.')
        }
        throw error
      }

      if (target) {
        await mkdir(path.dirname(target), { recursive: true })
        await writeFile(target, body, 'utf8')
        return {
          saved_to: target,
          format,
          bytes: Buffer.byteLength(body, 'utf8'),
          preview: body.slice(0, 500),
        }
      }

      const clipped = clip(body)
      if (!clipped.truncated) return clipped.text
      return `${clipped.text}\n\n[Only the first ${MAX_INLINE_CHARS} characters are shown. Call get_result again with save_path to get the whole result.]`
    },
  ),
)

server.registerTool(
  'translate',
  {
    title: 'Translate a transcript',
    description:
      'Translate a completed transcript into another language and store it next to the original. Costs no credits. Can take a few minutes on a long recording. Returns the translated text. For translated subtitles, call get_result afterwards with translation_language and format srt or vtt. Asking again for a language that exists returns the stored translation.',
    inputSchema: {
      id: idSchema,
      language: z
        .string()
        .regex(/^[a-zA-Z0-9-]{1,12}$/)
        .describe('Target language code, for example "es", "fr", "de", "ja" or "pt".'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  run(async (args: { id: string; language: string }, extra) => {
    const language = args.language.toLowerCase()
    const translation = await withHeartbeat(
      extra,
      'Translating',
      once(`translate:${args.id}:${language}`, () =>
        api<any>('POST', `/transcriptions/${args.id}/translations`, {
          body: { language },
          timeoutMs: LONG_CALL_MS,
        }),
      ),
    )
    const out: Record<string, unknown> = {
      transcription_id: translation.transcription_id,
      language: translation.language,
      language_name: translation.language_name,
    }
    if (translation.passages) out.passages = translation.passages
    if (typeof translation.text === 'string') {
      const clipped = clip(translation.text)
      out.text = clipped.text
      if (clipped.truncated) {
        out.text_truncated = `Only the first ${MAX_INLINE_CHARS} characters are shown. Use get_result with translation_language and save_path for the whole translation.`
      }
    } else {
      out.next_step = `This translation already existed. Call get_result with translation_language "${translation.language}" to read it.`
    }
    return out
  }),
)

server.registerTool(
  'summarize',
  {
    title: 'Summarize a transcript',
    description:
      'Write a Markdown summary of a completed transcript: key points, a short summary and notable quotes for each stretch of the recording. Costs no credits. Can take a few minutes on a long recording. If a summary already exists it is returned.',
    inputSchema: { id: idSchema },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  run(async (args: { id: string }, extra) => {
    const summary = await withHeartbeat(
      extra,
      'Summarizing',
      once(`summarize:${args.id}`, () =>
        api<any>('POST', `/transcriptions/${args.id}/summary`, { timeoutMs: LONG_CALL_MS }),
      ),
    )
    return clip(String(summary.text || '')).text
  }),
)

server.registerTool(
  'list_transcriptions',
  {
    title: 'List transcriptions',
    description:
      'List recent transcription jobs on the account, newest first. Filter by status or source, or page back with the before value from the last call. Free.',
    inputSchema: {
      limit: z.number().int().min(1).max(100).optional().describe('How many jobs to return. Default 20.'),
      status: z.enum(['pending', 'processing', 'completed', 'failed']).optional(),
      source: z.enum(['upload', 'url', 'youtube']).optional(),
      before: z.string().optional().describe('Only jobs created before this ISO 8601 time. Pass next_before from the last page.'),
      created_after: z.string().optional().describe('Only jobs created after this ISO 8601 time.'),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  run(
    async (args: {
      limit?: number
      status?: string
      source?: string
      before?: string
      created_after?: string
    }) => {
      const page = await api<{ data: Job[]; has_more: boolean; next_before: string | null }>(
        'GET',
        '/transcriptions',
        { query: { ...args } },
      )
      return {
        transcriptions: page.data.map((job) => ({
          id: job.id,
          status: job.status,
          source: job.source,
          file_name: job.file_name,
          duration_seconds: job.duration_seconds ?? null,
          credit_cost: job.credit_cost ?? null,
          error: job.error ?? null,
          created_at: job.created_at,
          completed_at: job.completed_at ?? null,
        })),
        has_more: page.has_more,
        next_before: page.next_before,
      }
    },
  ),
)

server.registerTool(
  'get_credits',
  {
    title: 'Get credit balance',
    description:
      'Read the PlainScribe credit balance, roughly how many minutes of transcription it covers, and the price per hour. Use it before a transcription when cost matters. Free.',
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  run(async () => {
    const credits = await api<any>('GET', '/credits')
    return {
      balance: credits.balance,
      trailing_balance: credits.trailing_balance,
      estimated_transcription_minutes: credits.estimated_transcription_minutes,
      price_per_hour_usd: credits.price_per_hour_usd,
    }
  }),
)

const flag = process.argv[2]
if (flag === '--version' || flag === '-v') {
  console.log(VERSION)
} else if (flag === '--help' || flag === '-h') {
  console.log(
    [
      `plainscribe-mcp ${VERSION}`,
      'MCP server for PlainScribe. It speaks MCP over stdio, so an MCP client starts it for you.',
      '',
      'Needs the PLAINSCRIBE_API_KEY environment variable.',
      `Create a key at ${API_KEYS_URL}`,
      'Setup guide: https://www.plainscribe.com/developers',
    ].join('\n'),
  )
} else {
  await server.connect(new StdioServerTransport())
}
