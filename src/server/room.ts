import { randomUUID } from 'node:crypto'
import {
  expectedPositionSec,
  type ChatMessage,
  type MediaInfo,
  type PeerInfo,
  type PlaybackState,
  type RoomSnapshot,
} from '../shared/protocol.ts'

/** Below this a seek intent is treated as noise and ignored. */
const SEEK_EPSILON_SEC = 0.25

export interface RoomEvents {
  onState(state: PlaybackState): void
  onRoster(peers: PeerInfo[]): void
  onMedia(media: MediaInfo | null): void
  onChat(message: ChatMessage): void
}

interface PeerRecord extends PeerInfo {
  lastSeenMs: number
}

export interface PeerReport {
  positionSec: number
  paused: boolean
  durationSec: number | null
  driftMs: number | null
  rttMs: number | null
}

/**
 * Single source of truth for playback. Every peer mirrors this state instead of
 * talking to the others, which is what keeps the sync loop from oscillating.
 */
export class Room {
  private readonly peers = new Map<string, PeerRecord>()
  private media: MediaInfo | null = null
  private state: PlaybackState = {
    paused: true,
    positionSec: 0,
    atServerTimeMs: Date.now(),
    mediaId: null,
    revision: 0,
  }

  constructor(
    private readonly uploadBudgetMbps: number,
    private readonly events: RoomEvents,
  ) {}

  join(name: string, isHost: boolean): string {
    const id = randomUUID()
    this.peers.set(id, {
      id,
      name,
      isHost,
      connected: true,
      driftMs: null,
      rttMs: null,
      positionSec: null,
      lastSeenMs: Date.now(),
    })
    this.events.onRoster(this.roster())
    return id
  }

  leave(peerId: string): void {
    if (this.peers.delete(peerId)) this.events.onRoster(this.roster())
  }

  report(peerId: string, report: PeerReport): void {
    const peer = this.peers.get(peerId)
    if (!peer) return

    peer.positionSec = report.positionSec
    peer.driftMs = report.driftMs
    peer.rttMs = report.rttMs
    peer.lastSeenMs = Date.now()

    if (this.media && this.media.durationSec === null && report.durationSec) {
      this.media = { ...this.media, durationSec: report.durationSec }
      this.events.onMedia(this.media)
    }
    this.events.onRoster(this.roster())
  }

  applyIntent(action: 'play' | 'pause' | 'toggle' | 'seek', positionSec?: number): void {
    if (!this.state.mediaId) return

    const now = Date.now()
    const current = expectedPositionSec(this.state, now)
    const resolved = action === 'toggle' ? (this.state.paused ? 'play' : 'pause') : action

    let next: PlaybackState
    switch (resolved) {
      case 'play':
        if (!this.state.paused) return
        next = { ...this.state, paused: false, positionSec: current, atServerTimeMs: now }
        break
      case 'pause':
        if (this.state.paused) return
        next = { ...this.state, paused: true, positionSec: current, atServerTimeMs: now }
        break
      case 'seek': {
        if (positionSec === undefined || !Number.isFinite(positionSec)) return
        const target = Math.max(0, positionSec)
        if (Math.abs(target - current) < SEEK_EPSILON_SEC) return
        next = { ...this.state, positionSec: target, atServerTimeMs: now }
        break
      }
    }

    this.state = { ...next, revision: this.state.revision + 1 }
    this.events.onState(this.state)
  }

  setMedia(media: MediaInfo | null): void {
    this.media = media
    this.state = {
      paused: true,
      positionSec: 0,
      atServerTimeMs: Date.now(),
      mediaId: media?.id ?? null,
      revision: this.state.revision + 1,
    }
    this.events.onMedia(this.media)
    this.events.onState(this.state)
  }

  /** Re-anchors the state on the current clock so every peer snaps back to it. */
  resync(): void {
    const now = Date.now()
    this.state = {
      ...this.state,
      positionSec: expectedPositionSec(this.state, now),
      atServerTimeMs: now,
      revision: this.state.revision + 1,
    }
    this.events.onState(this.state)
  }

  chat(peerId: string, text: string): void {
    const trimmed = text.trim().slice(0, 500)
    if (!trimmed) return
    this.events.onChat({
      from: this.peers.get(peerId)?.name ?? 'inconnu',
      text: trimmed,
      atServerTimeMs: Date.now(),
    })
  }

  snapshot(): RoomSnapshot {
    return {
      media: this.media,
      state: this.state,
      peers: this.roster(),
      uploadBudgetMbps: this.uploadBudgetMbps,
    }
  }

  currentState(): PlaybackState {
    return this.state
  }

  currentMedia(): MediaInfo | null {
    return this.media
  }

  private roster(): PeerInfo[] {
    return [...this.peers.values()].map(({ lastSeenMs: _lastSeenMs, ...peer }) => peer)
  }
}
