import { WebSocket } from 'ws'
import {
  PROTOCOL_VERSION,
  SYNC,
  expectedPositionSec,
  type ClientMessage,
  type MediaInfo,
  type PlaybackState,
  type ServerMessage,
} from '../shared/protocol.ts'
import { MpvClient, findMpvBinary } from './mpv.ts'
import { ClockSync, DriftController } from './sync.ts'

/**
 * Window during which we ignore mpv's own events after we changed something.
 * Without it, applying a remote pause looks like a local pause and echoes back.
 */
const ECHO_SUPPRESSION_MS = 800
const RECONNECT_DELAY_MS = 2000

export interface PeerOptions {
  serverUrl: string
  name: string
  isHost: boolean
  mpvBinary?: string
  onLog?: (line: string) => void
}

export interface RunningPeer {
  close(): void
}

export async function startPeer(options: PeerOptions): Promise<RunningPeer> {
  const log = options.onLog ?? ((line: string) => console.log(line))
  const mpv = await MpvClient.launch(findMpvBinary(options.mpvBinary))
  const clock = new ClockSync()
  const drift = new DriftController()

  let socket: WebSocket | null = null
  let state: PlaybackState | null = null
  let media: MediaInfo | null = null
  let loadedMediaId: string | null = null
  let desiredPaused = true
  let suppressUntil = 0
  let closed = false

  const send = (message: ClientMessage): void => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
  }

  const suppress = (): void => {
    suppressUntil = Date.now() + ECHO_SUPPRESSION_MS
  }

  const suppressed = (): boolean => Date.now() < suppressUntil

  async function loadMedia(next: MediaInfo | null): Promise<void> {
    media = next
    if (!next || next.id === loadedMediaId) return
    loadedMediaId = next.id
    suppress()
    await mpv.loadFile(new URL(next.streamPath, options.serverUrl).toString())
    await mpv.setProperty('pause', true)
    drift.reset()
    log(`Chargé: ${next.name}`)
  }

  async function applyState(next: PlaybackState): Promise<void> {
    state = next
    if (!next.mediaId) return

    desiredPaused = next.paused
    suppress()
    await mpv.setProperty('speed', 1)
    await mpv.setProperty('pause', next.paused)

    const expected = expectedPositionSec(next, clock.serverNow())
    const actual = await mpv.getProperty<number>('time-pos')
    if (actual === null || Math.abs(actual - expected) > SYNC.hardSeekThresholdSec) {
      await mpv.command('seek', expected, 'absolute').catch(() => undefined)
    }
    drift.reset()
  }

  await mpv.observeProperty('pause', (value) => {
    if (typeof value !== 'boolean' || suppressed() || value === desiredPaused) return
    desiredPaused = value
    send({ t: 'intent', action: value ? 'pause' : 'play' })
  })

  mpv.on('seek', () => {
    if (suppressed() || !state?.mediaId) return
    void (async () => {
      const actual = await mpv.getProperty<number>('time-pos')
      if (actual === null || !state) return
      const expected = expectedPositionSec(state, clock.serverNow())
      if (Math.abs(actual - expected) > SYNC.hardSeekThresholdSec) {
        send({ t: 'intent', action: 'seek', positionSec: actual })
      }
    })()
  })

  mpv.onExit(() => {
    log('mpv fermé, arrêt du pair.')
    close()
    process.exit(0)
  })

  function connect(): void {
    if (closed) return
    const wsUrl = new URL('/ws', options.serverUrl)
    wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'
    socket = new WebSocket(wsUrl)

    socket.on('open', () => {
      log(`Connecté à ${options.serverUrl}`)
      send({ t: 'hello', name: options.name, version: PROTOCOL_VERSION, isHost: options.isHost, role: 'peer' })
    })

    socket.on('message', (raw) => {
      let message: ServerMessage
      try {
        message = JSON.parse(raw.toString()) as ServerMessage
      } catch {
        return
      }

      switch (message.t) {
        case 'welcome':
          clock.accept(Date.now(), message.serverTimeMs)
          void loadMedia(message.room.media).then(() => applyState(message.room.state))
          break
        case 'clock-pong':
          clock.accept(message.clientTimeMs, message.serverTimeMs)
          break
        case 'media':
          void loadMedia(message.media)
          break
        case 'state':
          void applyState(message.state)
          break
        case 'error':
          log(`Erreur serveur: ${message.message}`)
          break
        case 'roster':
        case 'chat':
          break
      }
    })

    socket.on('close', () => {
      if (closed) return
      log('Déconnecté, nouvelle tentative dans 2 s.')
      setTimeout(connect, RECONNECT_DELAY_MS)
    })

    socket.on('error', () => socket?.close())
  }

  const clockTimer = setInterval(() => send({ t: 'clock-ping', clientTimeMs: Date.now() }), SYNC.clockPingIntervalMs)

  const syncTimer = setInterval(() => {
    void (async () => {
      if (!state?.mediaId) return
      const [actual, paused, duration] = await Promise.all([
        mpv.getProperty<number>('time-pos'),
        mpv.getProperty<boolean>('pause'),
        mpv.getProperty<number>('duration'),
      ])
      if (actual === null) return

      const expected = expectedPositionSec(state, clock.serverNow())
      const driftSec = actual - expected

      if (!state.paused && paused === false && !suppressed()) {
        const action = drift.evaluate(driftSec, expected)
        if (action.kind === 'seek') {
          suppress()
          await mpv.command('seek', action.toSec, 'absolute').catch(() => undefined)
        } else if (action.kind === 'speed') {
          await mpv.setProperty('speed', action.speed)
        }
      } else if (state.paused && Math.abs(driftSec) > SYNC.hardSeekThresholdSec && !suppressed()) {
        suppress()
        await mpv.command('seek', expected, 'absolute').catch(() => undefined)
      }

      send({
        t: 'report',
        positionSec: actual,
        paused: paused ?? true,
        durationSec: duration ?? media?.durationSec ?? null,
        driftMs: Math.round(driftSec * 1000),
        rttMs: clock.rttMs,
      })
    })()
  }, SYNC.reportIntervalMs)

  function close(): void {
    closed = true
    clearInterval(clockTimer)
    clearInterval(syncTimer)
    socket?.close()
    mpv.close()
  }

  connect()
  return { close }
}
