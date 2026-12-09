import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import * as tusModule from 'tus-js-client'
import { api } from './client.mjs'

// tus-js-client ships CommonJS. Depending on how Node maps it, Upload is a
// named export or sits on the default export.
const tus: typeof tusModule = (tusModule as any).Upload ? tusModule : (tusModule as any).default

export const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024
const TUS_ABOVE_BYTES = 6 * 1024 * 1024

export const SUPPORTED_EXTENSIONS = [
  'aac', 'aif', 'aifc', 'aiff', 'au', 'avi', 'caf', 'flac', 'm4a', 'm4v', 'mkv', 'mov',
  'mp3', 'mp4', 'mpeg', 'mpg', 'oga', 'ogg', 'opus', 'ts', 'wav', 'wave', 'weba', 'webm',
]

type UploadReservation = {
  id: string
  file_name: string
  size_bytes: number
  content_type: string
  upload: { method: 'PUT'; url: string; headers: Record<string, string> }
  resumable_upload: {
    recommended: boolean
    endpoint: string
    chunk_size_bytes: number
    headers: { 'x-signature': string; 'Upload-Metadata': string }
  }
}

export function expandPath(input: string): string {
  const trimmed = input.trim()
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/')) return path.join(os.homedir(), trimmed.slice(2))
  return path.resolve(trimmed)
}

function decodeTusMetadata(header: string): Record<string, string> {
  return Object.fromEntries(
    header.split(',').map((entry) => {
      const pair = entry.trim()
      const separator = pair.indexOf(' ')
      if (separator === -1) return [pair, '']
      return [
        pair.slice(0, separator),
        Buffer.from(pair.slice(separator + 1), 'base64').toString('utf8'),
      ]
    }),
  )
}

async function putWhole(reservation: UploadReservation, filePath: string, signal?: AbortSignal) {
  const bytes = await readFile(filePath)
  const response = await fetch(reservation.upload.url, {
    method: 'PUT',
    headers: reservation.upload.headers,
    body: bytes,
    signal,
  })
  if (!response.ok) {
    // The body can echo the signed URL, so only the status is reported.
    throw new Error(`The file upload was rejected by storage (HTTP ${response.status}).`)
  }
}

function putResumable(
  reservation: UploadReservation,
  filePath: string,
  sizeBytes: number,
  onProgress?: (sent: number, total: number) => void,
  signal?: AbortSignal,
) {
  const config = reservation.resumable_upload
  return new Promise<void>((resolve, reject) => {
    const upload = new tus.Upload(createReadStream(filePath) as any, {
      endpoint: config.endpoint,
      headers: { 'x-signature': config.headers['x-signature'] },
      metadata: decodeTusMetadata(config.headers['Upload-Metadata']),
      uploadSize: sizeBytes,
      chunkSize: config.chunk_size_bytes,
      retryDelays: [0, 3000, 5000, 10000, 20000],
      storeFingerprintForResuming: false,
      onProgress: (sent: number, total: number) => onProgress?.(sent, total),
      onError: (error: Error) => {
        const status = (error as any)?.originalResponse?.getStatus?.()
        reject(
          new Error(
            status
              ? `The resumable upload was rejected by storage (HTTP ${status}).`
              : 'The resumable upload failed before it finished. Check the connection and try again.',
          ),
        )
      },
      onSuccess: () => resolve(),
    })
    signal?.addEventListener(
      'abort',
      () => {
        upload.abort().catch(() => {})
        reject(new Error('The upload was cancelled.'))
      },
      { once: true },
    )
    upload.start()
  })
}

/**
 * Reserves an upload, sends the file bytes and returns the upload id that
 * POST /transcriptions takes.
 */
export async function uploadLocalFile(
  inputPath: string,
  options: { onProgress?: (sent: number, total: number) => void; signal?: AbortSignal } = {},
): Promise<{ uploadId: string; fileName: string; sizeBytes: number; method: 'put' | 'tus' }> {
  const filePath = expandPath(inputPath)
  const info = await stat(filePath).catch(() => null)
  if (!info) throw new Error(`No file found at ${filePath}.`)
  if (!info.isFile()) throw new Error(`${filePath} is not a file.`)
  if (info.size === 0) throw new Error(`${filePath} is empty.`)
  if (info.size > MAX_UPLOAD_BYTES) {
    throw new Error(`${filePath} is larger than 1GB, which is the upload limit.`)
  }

  const fileName = path.basename(filePath)
  const extension = fileName.includes('.') ? fileName.split('.').pop()!.toLowerCase() : ''
  if (!SUPPORTED_EXTENSIONS.includes(extension)) {
    throw new Error(
      `Unsupported file type "${extension || '(none)'}". Supported: ${SUPPORTED_EXTENSIONS.join(', ')}.`,
    )
  }

  // content_type is left out on purpose: the API picks the right one from the extension.
  const reservation = await api<UploadReservation>('POST', '/uploads', {
    idempotencyKey: randomUUID(),
    body: { file_name: fileName, size_bytes: info.size },
  })

  const useTus = reservation.resumable_upload?.recommended ?? info.size > TUS_ABOVE_BYTES
  if (useTus) {
    await putResumable(reservation, filePath, info.size, options.onProgress, options.signal)
  } else {
    await putWhole(reservation, filePath, options.signal)
  }

  return {
    uploadId: reservation.id,
    fileName,
    sizeBytes: info.size,
    method: useTus ? 'tus' : 'put',
  }
}
