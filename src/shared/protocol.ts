export const PROTOCOL_VERSION = 1

/** Tuning for the drift correction loop, shared so both ends agree. */
export const SYNC = {
  /** Beyond this drift a soft correction would take too long, so seek instead. */
  hardSeekThresholdSec: 1,
  /** Below this drift the streams are close enough to leave alone. */
  softCorrectThresholdSec: 0.15,
  /** Once a soft correction brings drift under this, restore normal speed. */
  settleThresholdSec: 0.05,
  /** Hard cap on playback speed change, keeps audio pitch artefacts inaudible. */
  maxSpeedAdjust: 0.1,
  reportIntervalMs: 500,
  clockPingIntervalMs: 2000,
} as const

export interface MediaInfo {
  id: string
  name: string
  sizeBytes: number
  /** Path relative to the host media root, already URL encoded. */
  streamPath: string
  /** Reported by the first peer that manages to load the file. */
  durationSec: number | null
}

export interface PeerInfo {
  id: string
  name: string
  isHost: boolean
  connected: boolean
  /** Signed offset between this peer and the authoritative state. */
  driftMs: number | null
  rttMs: number | null
  positionSec: number | null
}

export interface PlaybackState {
  paused: boolean
  positionSec: number
  /** Server clock reading at which positionSec was true. */
  atServerTimeMs: number
  mediaId: string | null
  /** Increments on every change, lets peers discard out of order updates. */
  revision: number
}

export interface RoomSnapshot {
  media: MediaInfo | null
  state: PlaybackState
  peers: PeerInfo[]
  /** Host upload ceiling in Mbps, used to warn before a file starves the link. */
  uploadBudgetMbps: number
}

export interface ChatMessage {
  from: string
  text: string
  atServerTimeMs: number
}

export type ClientMessage =
  | { t: 'hello'; name: string; version: number; isHost: boolean; role: 'peer' | 'panel' }
  | { t: 'clock-ping'; clientTimeMs: number }
  | { t: 'intent'; action: 'play' | 'pause' | 'toggle' | 'seek'; positionSec?: number }
  | {
      t: 'report'
      positionSec: number
      paused: boolean
      durationSec: number | null
      /** Computed by the peer, which alone knows its own clock offset. */
      driftMs: number | null
      rttMs: number | null
    }
  | { t: 'resync' }
  | { t: 'chat'; text: string }

export type ServerMessage =
  | { t: 'welcome'; peerId: string; serverTimeMs: number; room: RoomSnapshot }
  | { t: 'clock-pong'; clientTimeMs: number; serverTimeMs: number }
  | { t: 'state'; state: PlaybackState }
  | { t: 'roster'; peers: PeerInfo[] }
  | { t: 'media'; media: MediaInfo | null }
  | { t: 'chat'; message: ChatMessage }
  | { t: 'error'; message: string }

/** Where the authoritative state says playback should be right now. */
export function expectedPositionSec(state: PlaybackState, serverNowMs: number): number {
  if (state.paused) return state.positionSec
  return state.positionSec + Math.max(0, serverNowMs - state.atServerTimeMs) / 1000
}

/**
 * Average bitrate of the whole file. Direct play needs the host upload to stay
 * above this, so it is the number that decides whether a file is streamable.
 */
export function averageBitrateMbps(sizeBytes: number, durationSec: number | null): number | null {
  if (!durationSec || durationSec <= 0) return null
  return (sizeBytes * 8) / durationSec / 1_000_000
}

export function parseClientMessage(raw: string): ClientMessage | null {
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value === 'object' && value !== null && typeof (value as { t?: unknown }).t === 'string') {
      return value as ClientMessage
    }
  } catch {
    return null
  }
  return null
}
