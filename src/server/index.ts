import { randomUUID } from 'node:crypto'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { extname, join, resolve } from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import { parseClientMessage, type MediaInfo, type ServerMessage } from '../shared/protocol.ts'
import { listLibrary, resolveInsideRoot, serveFile } from './media.ts'
import { Room } from './room.ts'

const STATIC_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
}

export interface ServerOptions {
  port: number
  mediaRoot: string
  uploadBudgetMbps: number
  webRoot?: string
}

export interface RunningServer {
  port: number
  room: Room
  close(): Promise<void>
}

export function startServer(options: ServerOptions): Promise<RunningServer> {
  const mediaRoot = resolve(options.mediaRoot)
  const sockets = new Map<WebSocket, { id: string | null; name: string }>()

  const send = (socket: WebSocket, message: ServerMessage): void => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message))
  }
  const broadcast = (message: ServerMessage): void => {
    for (const socket of sockets.keys()) send(socket, message)
  }

  const room = new Room(options.uploadBudgetMbps, {
    onState: (state) => broadcast({ t: 'state', state }),
    onRoster: (peers) => broadcast({ t: 'roster', peers }),
    onMedia: (media) => broadcast({ t: 'media', media }),
    onChat: (message) => broadcast({ t: 'chat', message }),
  })

  const httpServer = createServer((req, res) => {
    handleRequest(req, res, { mediaRoot, room, webRoot: options.webRoot }).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end('Internal error')
    })
  })

  const wss = new WebSocketServer({ server: httpServer, path: '/ws' })

  wss.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const message = parseClientMessage(raw.toString())
      if (!message) return

      if (message.t === 'hello') {
        // Panels watch and steer the room without ever appearing as a player.
        const peerId = message.role === 'panel' ? null : room.join(message.name, message.isHost)
        sockets.set(socket, { id: peerId, name: message.name })
        send(socket, {
          t: 'welcome',
          peerId: peerId ?? 'panel',
          serverTimeMs: Date.now(),
          room: room.snapshot(),
        })
        return
      }

      const client = sockets.get(socket)
      if (!client) return

      switch (message.t) {
        case 'clock-ping':
          send(socket, { t: 'clock-pong', clientTimeMs: message.clientTimeMs, serverTimeMs: Date.now() })
          break
        case 'intent':
          room.applyIntent(message.action, message.positionSec)
          break
        case 'report':
          if (client.id) room.report(client.id, message)
          break
        case 'resync':
          room.resync()
          break
        case 'chat':
          room.chat(client.name, message.text)
          break
      }
    })

    socket.on('close', () => {
      const client = sockets.get(socket)
      sockets.delete(socket)
      if (client?.id) room.leave(client.id)
    })
  })

  return new Promise((resolvePromise, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(options.port, () => {
      const address = httpServer.address()
      resolvePromise({
        port: typeof address === 'object' && address !== null ? address.port : options.port,
        room,
        close: () =>
          new Promise((done) => {
            wss.close()
            httpServer.close(() => done())
          }),
      })
    })
  })
}

interface RequestContext {
  mediaRoot: string
  room: Room
  webRoot?: string
}

async function handleRequest(req: IncomingMessage, res: ServerResponse, ctx: RequestContext): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost')

  if (url.pathname === '/api/room') {
    json(res, ctx.room.snapshot())
    return
  }

  if (url.pathname === '/api/library') {
    json(res, await listLibrary(ctx.mediaRoot))
    return
  }

  if (url.pathname === '/api/load' && req.method === 'POST') {
    const body = await readJson(req)
    const relPath = typeof body?.relPath === 'string' ? body.relPath : null
    if (!relPath) {
      res.writeHead(400).end('relPath required')
      return
    }
    const absPath = resolveInsideRoot(ctx.mediaRoot, relPath)
    if (!absPath || !existsSync(absPath)) {
      res.writeHead(404).end('Not found')
      return
    }
    const media: MediaInfo = {
      id: randomUUID(),
      name: relPath.split('/').pop() ?? relPath,
      sizeBytes: statSync(absPath).size,
      streamPath: '/media/' + relPath.split('/').map(encodeURIComponent).join('/'),
      durationSec: null,
    }
    ctx.room.setMedia(media)
    json(res, media)
    return
  }

  if (url.pathname.startsWith('/media/')) {
    const relPath = decodeURIComponent(url.pathname.slice('/media/'.length))
    const absPath = resolveInsideRoot(ctx.mediaRoot, relPath)
    if (!absPath) {
      res.writeHead(403).end('Forbidden')
      return
    }
    serveFile(req, res, absPath)
    return
  }

  serveStatic(res, url.pathname, ctx.webRoot)
}

function serveStatic(res: ServerResponse, pathname: string, webRoot?: string): void {
  if (!webRoot || !existsSync(webRoot)) {
    res
      .writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      .end('Control panel not built. Run "npm run web" for dev, or "npm run build".')
    return
  }

  const candidate = resolveInsideRoot(webRoot, pathname === '/' ? 'index.html' : pathname.slice(1))
  const target = candidate && existsSync(candidate) && statSync(candidate).isFile() ? candidate : join(webRoot, 'index.html')

  res.writeHead(200, { 'Content-Type': STATIC_TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream' })
  createReadStream(target).pipe(res)
}

function json(res: ServerResponse, payload: unknown): void {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(payload))
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>
  } catch {
    return null
  }
}
