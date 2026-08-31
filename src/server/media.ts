import { createReadStream, statSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { extname, join, relative, resolve, sep } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'

const CONTENT_TYPES: Record<string, string> = {
  '.mkv': 'video/x-matroska',
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.ts': 'video/mp2t',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv',
}

const VIDEO_EXTENSIONS = new Set(Object.keys(CONTENT_TYPES))
const MAX_LIBRARY_DEPTH = 6
const MAX_LIBRARY_ENTRIES = 2000

export interface LibraryEntry {
  relPath: string
  name: string
  sizeBytes: number
}

export async function listLibrary(root: string): Promise<LibraryEntry[]> {
  const entries: LibraryEntry[] = []

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_LIBRARY_DEPTH || entries.length >= MAX_LIBRARY_ENTRIES) return
    let children
    try {
      children = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const child of children) {
      if (entries.length >= MAX_LIBRARY_ENTRIES) return
      if (child.name.startsWith('.')) continue
      const full = join(dir, child.name)
      if (child.isDirectory()) {
        await walk(full, depth + 1)
      } else if (VIDEO_EXTENSIONS.has(extname(child.name).toLowerCase())) {
        const info = await stat(full).catch(() => null)
        if (info) {
          entries.push({
            relPath: relative(root, full).split(sep).join('/'),
            name: child.name,
            sizeBytes: info.size,
          })
        }
      }
    }
  }

  await walk(root, 0)
  return entries.sort((a, b) => a.relPath.localeCompare(b.relPath))
}

/**
 * Resolves a client supplied path inside the media root, refusing anything that
 * escapes it. Returns null rather than throwing so callers answer 404, not 500.
 */
export function resolveInsideRoot(root: string, relPath: string): string | null {
  const target = resolve(root, relPath)
  const rootWithSep = resolve(root).endsWith(sep) ? resolve(root) : resolve(root) + sep
  if (target !== resolve(root) && !target.startsWith(rootWithSep)) return null
  return target
}

interface ByteRange {
  start: number
  end: number
}

/** Parses a single byte range, the only form players actually send. */
export function parseRange(header: string | undefined, sizeBytes: number): ByteRange | null | 'unsatisfiable' {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return null

  const [, rawStart = '', rawEnd = ''] = match
  if (rawStart === '' && rawEnd === '') return 'unsatisfiable'

  let start: number
  let end: number
  if (rawStart === '') {
    const suffixLength = Number(rawEnd)
    if (suffixLength <= 0) return 'unsatisfiable'
    start = Math.max(0, sizeBytes - suffixLength)
    end = sizeBytes - 1
  } else {
    start = Number(rawStart)
    end = rawEnd === '' ? sizeBytes - 1 : Math.min(Number(rawEnd), sizeBytes - 1)
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= sizeBytes) {
    return 'unsatisfiable'
  }
  return { start, end }
}

/**
 * Streams a file with Range support. This is the whole "transport" of the
 * project: bytes leave the disk untouched, no transcoding happens anywhere.
 */
export function serveFile(req: IncomingMessage, res: ServerResponse, absPath: string): void {
  let size: number
  try {
    size = statSync(absPath).size
  } catch {
    res.writeHead(404).end('Not found')
    return
  }

  const contentType = CONTENT_TYPES[extname(absPath).toLowerCase()] ?? 'application/octet-stream'
  const range = parseRange(req.headers.range, size)

  if (range === 'unsatisfiable') {
    res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end()
    return
  }

  const start = range ? range.start : 0
  const end = range ? range.end : size - 1
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Content-Length': String(end - start + 1),
    'Cache-Control': 'no-store',
  }
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`

  res.writeHead(range ? 206 : 200, headers)
  if (req.method === 'HEAD') {
    res.end()
    return
  }

  const stream = createReadStream(absPath, { start, end })
  stream.on('error', () => res.destroy())
  res.on('close', () => stream.destroy())
  stream.pipe(res)
}
