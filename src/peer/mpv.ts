import { spawn, type ChildProcess } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const IS_WINDOWS = process.platform === 'win32'
const BINARY_NAMES = IS_WINDOWS ? ['mpvnet.exe', 'mpv.exe'] : ['mpv']

const WINDOWS_FALLBACKS = [
  join(process.env['LOCALAPPDATA'] ?? '', 'Programs', 'mpv.net', 'mpvnet.exe'),
  join(process.env['ProgramFiles'] ?? '', 'mpv.net', 'mpvnet.exe'),
  join(process.env['ProgramFiles'] ?? '', 'mpv', 'mpv.exe'),
  join(homedir(), 'scoop', 'apps', 'mpv.net', 'current', 'mpvnet.exe'),
  join(homedir(), 'scoop', 'apps', 'mpv', 'current', 'mpv.exe'),
]

export function findMpvBinary(override?: string): string {
  const explicit = override ?? process.env['FLUXX_MPV']
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`mpv introuvable: ${explicit}`)
    return explicit
  }

  for (const name of BINARY_NAMES) {
    try {
      const found = execFileSync(IS_WINDOWS ? 'where' : 'which', [name], { encoding: 'utf-8' })
        .split(/\r?\n/)
        .find((line) => line.trim().length > 0)
      if (found) return found.trim()
    } catch {
      // not on PATH, keep looking
    }
  }

  if (IS_WINDOWS) {
    const fallback = WINDOWS_FALLBACKS.find((candidate) => candidate && existsSync(candidate))
    if (fallback) return fallback
  }

  throw new Error(
    'mpv introuvable. Installe mpv.net (winget install mpvnet) ou pointe FLUXX_MPV vers le binaire.',
  )
}

interface PendingRequest {
  resolve(data: unknown): void
  reject(error: Error): void
}

type PropertyListener = (value: unknown) => void
type EventListener = () => void

/**
 * Thin wrapper over mpv's JSON IPC. The whole point of the project: instead of
 * writing a player, we drive an existing one over a newline delimited socket.
 */
export class MpvClient {
  private process: ChildProcess | null = null
  private socket: Socket | null = null
  private buffer = ''
  private nextRequestId = 1
  private readonly pending = new Map<number, PendingRequest>()
  private readonly propertyIds = new Map<number, string>()
  private readonly propertyListeners = new Map<string, PropertyListener[]>()
  private readonly eventListeners = new Map<string, EventListener[]>()
  private nextObserveId = 1

  private constructor(private readonly ipcPath: string) {}

  static async launch(binary: string, extraArgs: string[] = []): Promise<MpvClient> {
    const ipcPath = IS_WINDOWS
      ? `\\.\pipe\fluxx-${randomUUID()}`
      : join(tmpdir(), `fluxx-${randomUUID()}.sock`)

    const client = new MpvClient(ipcPath)
    client.process = spawn(
      binary,
      [
        `--input-ipc-server=${ipcPath}`,
        '--idle=yes',
        '--force-window=yes',
        '--keep-open=yes',
        '--hwdec=auto',
        '--cache=yes',
        '--demuxer-max-bytes=256MiB',
        ...extraArgs,
      ],
      { stdio: 'ignore', detached: false },
    )

    await client.connectWithRetry()
    return client
  }

  private async connectWithRetry(attempts = 60): Promise<void> {
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        this.socket = await new Promise<Socket>((resolvePromise, reject) => {
          const socket = connect(this.ipcPath)
          socket.once('connect', () => resolvePromise(socket))
          socket.once('error', reject)
        })
        this.socket.setEncoding('utf-8')
        this.socket.on('data', (chunk: string) => this.consume(chunk))
        return
      } catch {
        await new Promise((done) => setTimeout(done, 100))
      }
    }
    throw new Error("Impossible de joindre l'IPC de mpv")
  }

  private consume(chunk: string): void {
    this.buffer += chunk
    let newline = this.buffer.indexOf('\n')
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (line) this.dispatch(line)
      newline = this.buffer.indexOf('\n')
    }
  }

  private dispatch(line: string): void {
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }

    const requestId = payload['request_id']
    if (typeof requestId === 'number') {
      const pending = this.pending.get(requestId)
      if (pending) {
        this.pending.delete(requestId)
        if (payload['error'] === 'success') pending.resolve(payload['data'])
        else pending.reject(new Error(String(payload['error'])))
      }
      return
    }

    const event = payload['event']
    if (typeof event !== 'string') return

    if (event === 'property-change') {
      const name = this.propertyIds.get(Number(payload['id']))
      if (name) for (const listener of this.propertyListeners.get(name) ?? []) listener(payload['data'])
      return
    }

    for (const listener of this.eventListeners.get(event) ?? []) listener()
  }

  command(...args: unknown[]): Promise<unknown> {
    if (!this.socket) return Promise.reject(new Error('mpv non connecté'))
    const requestId = this.nextRequestId++
    const payload = JSON.stringify({ command: args, request_id: requestId }) + '\n'
    return new Promise((resolvePromise, reject) => {
      this.pending.set(requestId, { resolve: resolvePromise, reject })
      this.socket?.write(payload)
    })
  }

  async getProperty<T>(name: string): Promise<T | null> {
    try {
      return (await this.command('get_property', name)) as T
    } catch {
      return null
    }
  }

  async setProperty(name: string, value: unknown): Promise<void> {
    await this.command('set_property', name, value).catch(() => undefined)
  }

  async observeProperty(name: string, listener: PropertyListener): Promise<void> {
    const listeners = this.propertyListeners.get(name)
    if (listeners) {
      listeners.push(listener)
      return
    }
    this.propertyListeners.set(name, [listener])
    const id = this.nextObserveId++
    this.propertyIds.set(id, name)
    await this.command('observe_property', id, name)
  }

  on(event: string, listener: EventListener): void {
    this.eventListeners.set(event, [...(this.eventListeners.get(event) ?? []), listener])
  }

  async loadFile(url: string): Promise<void> {
    await this.command('loadfile', url, 'replace')
  }

  close(): void {
    this.socket?.destroy()
    this.process?.kill()
  }

  onExit(listener: () => void): void {
    this.process?.once('exit', listener)
  }
}
