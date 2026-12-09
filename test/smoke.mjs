// Local smoke test. Starts the built server over stdio and talks to it with the
// MCP SDK client. API calls go to a mock of the PlainScribe API in this process,
// so nothing here touches production or spends credits.
//
//   npm test

import http from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const SERVER = fileURLToPath(new URL('../dist/index.mjs', import.meta.url))
const FAKE_KEY = 'ps_test_0123456789abcdef_not_a_real_key'
const JOB_ID = '11111111-2222-4333-8444-555555555555'
const UPLOAD_ID = '3e07842c-39d8-4baf-a678-f4bca8678165'
const EXPECTED_TOOLS = [
  'transcribe_file', 'transcribe_url', 'transcribe_youtube', 'get_transcription', 'get_result',
  'translate', 'summarize', 'list_transcriptions', 'get_credits',
]

let failed = 0
function check(name, ok, detail = '') {
  if (!ok) failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `  ${detail}` : ''}`)
}

// ---- mock API ---------------------------------------------------------------

const seen = [] // { method, path, headers, body }
const stored = { put: 0, tus: 0, tusPatches: 0 }
let nextError = null

function job(status, extra = {}) {
  return {
    id: JOB_ID, object: 'transcription', status, source: 'upload', file_name: 'sample.mp3',
    mode: 'transcription', duration_seconds: status === 'completed' ? 100 : null,
    credit_cost: status === 'completed' ? 0.11 : null, provider: null, error: null,
    created_at: '2026-12-09T00:00:00.000Z', completed_at: status === 'completed' ? '2026-12-09T00:00:20.000Z' : null,
    expires_at: '2027-01-08T00:00:00.000Z', language: null, metadata: {}, callback_url: null,
    links: { self: 'x', result: 'x' }, ...extra,
  }
}

const mock = http.createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks)
  const url = new URL(req.url, 'http://mock')
  const route = url.pathname
  const origin = `http://127.0.0.1:${mock.address().port}`
  const isJson = (req.headers['content-type'] || '').includes('application/json')
  seen.push({ method: req.method, path: route, headers: req.headers, body: isJson && raw.length ? JSON.parse(raw.toString()) : null })

  const json = (status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
    res.end(JSON.stringify(body))
  }

  // Storage: signed PUT and TUS.
  if (route === '/storage/put' && req.method === 'PUT') {
    stored.put = raw.length
    return json(200, {})
  }
  if (route === '/storage/v1/upload/resumable/sign' && req.method === 'POST') {
    const ok = req.headers['x-signature'] === 'sig-123' && Boolean(req.headers['upload-metadata'])
    res.writeHead(ok ? 201 : 403, { Location: `${origin}/storage/v1/upload/resumable/sign/u1`, 'Tus-Resumable': '1.0.0' })
    return res.end()
  }
  if (route === '/storage/v1/upload/resumable/sign/u1' && req.method === 'PATCH') {
    stored.tus += raw.length
    stored.tusPatches += 1
    res.writeHead(204, { 'Upload-Offset': String(stored.tus), 'Tus-Resumable': '1.0.0' })
    return res.end()
  }

  // API.
  if (req.headers.authorization !== `Bearer ${FAKE_KEY}`) {
    return json(401, { error: { code: 'invalid_api_key', message: 'Invalid API key.', request_id: JOB_ID } })
  }
  if (nextError) {
    const error = nextError
    nextError = null
    return json(error.status, { error: { code: error.code, message: error.message, request_id: JOB_ID } })
  }
  const api = route.replace('/api/v1', '')
  if (api === '/credits') {
    return json(200, { object: 'credit_balance', balance: 12.5, trailing_balance: 0, estimated_transcription_minutes: 187, price_per_hour_usd: 4 })
  }
  if (api === '/uploads' && req.method === 'POST') {
    const body = JSON.parse(raw.toString())
    return json(201, {
      id: UPLOAD_ID, object: 'upload', file_name: body.file_name, size_bytes: body.size_bytes,
      content_type: 'audio/mpeg', status: 'pending', expires_at: 'x',
      upload: { method: 'PUT', url: `${origin}/storage/put?token=signed`, headers: { 'Content-Type': 'audio/mpeg' }, expires_at: 'x' },
      resumable_upload: {
        recommended: body.size_bytes > 6 * 1024 * 1024, protocol: 'tus-1.0',
        endpoint: `${origin}/storage/v1/upload/resumable/sign`, chunk_size_bytes: 6291456,
        headers: {
          'x-signature': 'sig-123',
          'Upload-Metadata': `bucketName ${Buffer.from('media').toString('base64')},objectName ${Buffer.from('a/b.mp3').toString('base64')}`,
        },
      },
    })
  }
  if (api === '/transcriptions' && req.method === 'POST') return json(202, job('pending'))
  if (api === '/transcriptions' && req.method === 'GET') {
    return json(200, { object: 'list', data: [job('completed')], has_more: false, next_before: null })
  }
  if (api === `/transcriptions/${JOB_ID}`) {
    return json(200, job('completed', url.searchParams.get('include') === 'text' ? { text: 'Hello from the mock.' } : {}))
  }
  if (api === `/transcriptions/${JOB_ID}/result` || api === `/transcriptions/${JOB_ID}/translations/es`) {
    const format = url.searchParams.get('format')
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    return res.end(format === 'srt' ? '1\n00:00:00,000 --> 00:00:02,000\nHello from the mock.\n' : 'Hello from the mock.')
  }
  if (api === `/transcriptions/${JOB_ID}/translations` && req.method === 'POST') {
    return json(201, { object: 'translation', transcription_id: JOB_ID, language: 'es', language_name: 'Spanish', passages: { total: 1, translated: 1 }, text: 'Hola desde el mock.', links: { result: 'x' } })
  }
  if (api === `/transcriptions/${JOB_ID}/summary` && req.method === 'POST') {
    return json(201, { object: 'summary', transcription_id: JOB_ID, text: '## Key points\n- A greeting.', sections: [] })
  }
  return json(404, { error: { code: 'not_found', message: 'Not found.', request_id: JOB_ID } })
})
await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve))
const API_BASE = `http://127.0.0.1:${mock.address().port}/api/v1`

// ---- helpers ----------------------------------------------------------------

const outputs = []
async function connect(env) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { PATH: process.env.PATH || '', HOME: os.homedir(), ...env },
    stderr: 'pipe',
  })
  transport.stderr?.on('data', (chunk) => outputs.push(chunk.toString()))
  const client = new Client({ name: 'smoke', version: '0.0.0' })
  await client.connect(transport)
  return client
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 })
  const text = result.content?.map((part) => part.text).join('\n') || ''
  outputs.push(text)
  let data = null
  try {
    data = JSON.parse(text)
  } catch {
    // plain text result
  }
  return { isError: Boolean(result.isError), text, data }
}

const workDir = await mkdtemp(path.join(os.tmpdir(), 'plainscribe-mcp-'))

try {
  // ---- 1. No key: handshake, tool list, plain error -------------------------
  const bare = await connect({})
  const info = bare.getServerVersion()
  check('initialize', info?.name === 'plainscribe', `${info?.name} ${info?.version}`)
  const { tools } = await bare.listTools()
  const names = tools.map((tool) => tool.name)
  check('tools/list returns the nine tools', names.length === 9 && EXPECTED_TOOLS.every((name) => names.includes(name)), names.join(', '))
  check('spending tools ask for confirmation', ['transcribe_file', 'transcribe_url', 'transcribe_youtube'].every((name) => /Confirm with the user/.test(tools.find((tool) => tool.name === name).description)))
  const noKey = await call(bare, 'get_credits')
  check('no key gives a plain error naming the env var', noKey.isError && noKey.text.includes('PLAINSCRIBE_API_KEY'), noKey.text.slice(0, 80))
  const noKeyFile = await call(bare, 'transcribe_url', { url: 'https://example.com/a.mp3' })
  check('no key blocks a transcription', noKeyFile.isError && noKeyFile.text.includes('PLAINSCRIBE_API_KEY'))
  await bare.close()

  // ---- 2. With a key, against the mock API ----------------------------------
  const client = await connect({ PLAINSCRIBE_API_KEY: FAKE_KEY, PLAINSCRIBE_API_BASE: API_BASE })

  const credits = await call(client, 'get_credits')
  check('get_credits', !credits.isError && credits.data?.balance === 12.5)

  const small = path.join(workDir, 'small.mp3')
  await writeFile(small, Buffer.alloc(200_000, 1))
  const smallJob = await call(client, 'transcribe_file', { path: small, wait_seconds: 10 })
  check('transcribe_file under 6MB uses the signed PUT', !smallJob.isError && stored.put === 200_000 && stored.tus === 0, smallJob.text.slice(0, 60))
  check('transcribe_file returns the text when the job finishes in time', smallJob.data?.status === 'completed' && smallJob.data?.text === 'Hello from the mock.')

  const big = path.join(workDir, 'big.wav')
  const bigSize = 7 * 1024 * 1024 + 123
  await writeFile(big, Buffer.alloc(bigSize, 2))
  const bigJob = await call(client, 'transcribe_file', { path: big, wait_seconds: 0 })
  check('transcribe_file over 6MB uses TUS in 6MB chunks', !bigJob.isError && stored.tus === bigSize && stored.tusPatches === 2, `${stored.tus} bytes in ${stored.tusPatches} chunks`)
  check('wait_seconds 0 returns the pending job at once', bigJob.data?.status === 'pending' && /get_transcription/.test(bigJob.data?.next_step || ''))

  const tusCreate = seen.find((entry) => entry.method === 'POST' && entry.path === '/storage/v1/upload/resumable/sign')
  check('TUS sends the signature and metadata it was given', tusCreate?.headers['x-signature'] === 'sig-123' && /bucketName bWVkaWE=/.test(tusCreate?.headers['upload-metadata'] || ''))
  check('storage requests never carry the API key', seen.filter((entry) => entry.path.startsWith('/storage')).every((entry) => !entry.headers.authorization))

  const missingFile = await call(client, 'transcribe_file', { path: path.join(workDir, 'nope.mp3') })
  check('missing file is a plain error', missingFile.isError && /No file found/.test(missingFile.text))
  const badType = path.join(workDir, 'notes.txt')
  await writeFile(badType, 'x')
  const badTypeResult = await call(client, 'transcribe_file', { path: badType })
  check('unsupported extension is refused before any upload', badTypeResult.isError && /Unsupported file type/.test(badTypeResult.text))

  const urlJob = await call(client, 'transcribe_url', { url: 'https://example.com/media/interview.mp3', language: 'en', wait_seconds: 0 })
  const urlPost = seen.filter((entry) => entry.method === 'POST' && entry.path === '/api/v1/transcriptions').at(-1)
  check('transcribe_url sends source.type url', !urlJob.isError && urlPost?.body?.source?.type === 'url' && urlPost.body.language === 'en')

  const ytJob = await call(client, 'transcribe_youtube', { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', wait_seconds: 0 })
  const ytPost = seen.filter((entry) => entry.method === 'POST' && entry.path === '/api/v1/transcriptions').at(-1)
  check('transcribe_youtube sends source.type youtube', !ytJob.isError && ytPost?.body?.source?.type === 'youtube' && ytPost.body.source.language === 'auto')

  const keyed = seen.filter((entry) => entry.method === 'POST' && ['/api/v1/uploads', '/api/v1/transcriptions'].includes(entry.path))
  const keys = keyed.map((entry) => entry.headers['idempotency-key'])
  check('every POST to /uploads and /transcriptions has its own Idempotency-Key', keyed.length === 6 && keys.every(Boolean) && new Set(keys).size === keys.length, `${keyed.length} requests`)

  const status = await call(client, 'get_transcription', { id: JOB_ID, include_text: true })
  check('get_transcription with text', !status.isError && status.data?.status === 'completed' && status.data?.text === 'Hello from the mock.')

  const text = await call(client, 'get_result', { id: JOB_ID })
  check('get_result defaults to plain text', !text.isError && text.text === 'Hello from the mock.')
  const target = path.join(workDir, 'out', 'sample.srt')
  const saved = await call(client, 'get_result', { id: JOB_ID, format: 'srt', save_path: target })
  check('get_result saves to a path', !saved.isError && saved.data?.saved_to === target && (await readFile(target, 'utf8')).startsWith('1\n00:00:00,000'))
  const again = await call(client, 'get_result', { id: JOB_ID, format: 'srt', save_path: target })
  check('get_result will not overwrite without being told', again.isError && /already exists/.test(again.text))
  const translated = await call(client, 'get_result', { id: JOB_ID, translation_language: 'es' })
  check('get_result reads a translation', !translated.isError && seen.at(-1).path.endsWith('/translations/es'))

  const translation = await call(client, 'translate', { id: JOB_ID, language: 'es' })
  check('translate', !translation.isError && translation.data?.text === 'Hola desde el mock.')
  const summary = await call(client, 'summarize', { id: JOB_ID })
  check('summarize', !summary.isError && summary.text.startsWith('## Key points'))
  const list = await call(client, 'list_transcriptions', { limit: 5, status: 'completed' })
  check('list_transcriptions', !list.isError && list.data?.transcriptions?.length === 1 && list.data.has_more === false)

  nextError = { status: 402, code: 'insufficient_credits', message: 'Not enough credits.' }
  const broke = await call(client, 'transcribe_url', { url: 'https://example.com/a.mp3', wait_seconds: 0 })
  check('402 says credits are needed and not to retry', broke.isError && /insufficient_credits/.test(broke.text) && /Do not retry/.test(broke.text))
  nextError = { status: 409, code: 'transcription_not_ready', message: 'Still processing.' }
  const early = await call(client, 'get_result', { id: JOB_ID })
  check('409 on a result says the job is not finished', early.isError && /not finished yet/.test(early.text))
  const badId = await call(client, 'get_transcription', { id: '../../credits' })
  check('a malformed id is refused before any request', badId.isError)
  await client.close()

  // ---- 3. Wrong key ---------------------------------------------------------
  const wrong = await connect({ PLAINSCRIBE_API_KEY: 'ps_wrong_key_value_123456', PLAINSCRIBE_API_BASE: API_BASE })
  const denied = await call(wrong, 'get_credits')
  check('401 points at the env var', denied.isError && /401/.test(denied.text) && denied.text.includes('PLAINSCRIBE_API_KEY'))
  await wrong.close()

  const everything = outputs.join('\n')
  check('the key never appears in tool output or stderr', !everything.includes(FAKE_KEY) && !everything.includes('ps_wrong_key_value_123456'))
} finally {
  await rm(workDir, { recursive: true, force: true })
  mock.close()
}

console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed')
process.exit(failed ? 1 : 0)
