import { SYNC } from '../shared/protocol.ts'

/** How much speed change per second of drift. 0.5 s of drift asks for 5 %. */
const SPEED_GAIN = 0.1
/** Samples kept for the min-RTT filter that rejects network jitter. */
const CLOCK_SAMPLE_WINDOW = 8

interface ClockSample {
  offsetMs: number
  rttMs: number
}

/**
 * NTP style clock alignment. Without it a peer compares its own wall clock
 * against the server's and mistakes a clock skew for a playback drift.
 */
export class ClockSync {
  private readonly samples: ClockSample[] = []

  accept(clientTimeMs: number, serverTimeMs: number): void {
    const now = Date.now()
    const rttMs = now - clientTimeMs
    if (rttMs < 0) return

    this.samples.push({ offsetMs: serverTimeMs - (clientTimeMs + now) / 2, rttMs })
    if (this.samples.length > CLOCK_SAMPLE_WINDOW) this.samples.shift()
  }

  /** The lowest RTT sample is the least distorted one, so it wins outright. */
  private best(): ClockSample | null {
    return this.samples.reduce<ClockSample | null>(
      (best, sample) => (best === null || sample.rttMs < best.rttMs ? sample : best),
      null,
    )
  }

  get ready(): boolean {
    return this.samples.length > 0
  }

  get rttMs(): number | null {
    return this.best()?.rttMs ?? null
  }

  serverNow(): number {
    return Date.now() + (this.best()?.offsetMs ?? 0)
  }
}

export type CorrectionAction =
  | { kind: 'none' }
  | { kind: 'seek'; toSec: number }
  | { kind: 'speed'; speed: number }

/**
 * Turns a drift measurement into the gentlest correction that will close it.
 * Small drifts are absorbed by nudging playback speed, which is inaudible;
 * only a large gap justifies a seek, which is always visible.
 */
export class DriftController {
  private correcting = false

  evaluate(driftSec: number, expectedSec: number): CorrectionAction {
    const magnitude = Math.abs(driftSec)

    if (magnitude > SYNC.hardSeekThresholdSec) {
      this.correcting = false
      return { kind: 'seek', toSec: expectedSec }
    }

    if (this.correcting && magnitude < SYNC.settleThresholdSec) {
      this.correcting = false
      return { kind: 'speed', speed: 1 }
    }

    if (magnitude > SYNC.softCorrectThresholdSec) {
      this.correcting = true
      const adjust = clamp(driftSec * SPEED_GAIN, -SYNC.maxSpeedAdjust, SYNC.maxSpeedAdjust)
      return { kind: 'speed', speed: 1 - adjust }
    }

    return { kind: 'none' }
  }

  reset(): void {
    this.correcting = false
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}
