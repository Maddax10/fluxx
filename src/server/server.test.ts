import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { WebSocket } from 'ws'
import { PROTOCOL_VERSION, type ServerMessage } from '../shared/protocol.ts'
import { parseRange, resolveInsideRoot } from './media.ts'
import { Room } from './room.ts'
import { startServer, type RunningServer } from './index.ts'

const SILENT_EVENTS = {
  onState: () => undefined,
  onRoster: () => undefined,
  onMedia: () => undefined,
  onChat: () => undefined,
}

describe('parseRange', () => {
  test('reads a closed range', () => {
    assert.deepEqual(parseRange('bytes=0-99', 1000), { start: 0, end: 99 })
  })

  test('reads an open ended range', () => {
    assert.deepEqual(parseRange('bytes=500-', 1000), { start: 500, end: 999 })
  })

  test('reads a suffix range', () => {
    assert.deepEqual(parseRange('bytes=-100', 1000), { start: 900, end: 999 })
  })

  test('clamps an end past the file size', () => {
    assert.deepEqual(parseRange('bytes=900-5000', 1000), { start: 900, end: 999 })
  })

  test('rejects a start past the file size', () => {
    assert.equal(parseRange('bytes=2000-', 1000), 'unsatisfiable')
  })

  test('treats a missing header as no range', () => {
    assert.equal(parseRange(undefined, 1000), null)
  })
})

describe('resolveInsideRoot', () => {
  test('refuses to escape the media root', () => {
    assert.equal(resolveInsideRoot('/media', '../etc/passwd'), null)
  })

  test('accepts a nested path', () => {
    assert.ok(resolveInsideRoot(process.cwd(), 'sub/file.mkv'))
  })
})

describe('Room', () => {
  function roomWithMedia() {
    const room = new Room(15, SILENT_EVENTS)
    room.setMedia({ id: 'm1', name: 'a.mkv', sizeBytes: 1000, streamPath: '/media/a.mkv', durationSec: null })
    return room
  }

  test('ignores intents while no media is loaded', () => {
    const room = new Room(15, SILENT_EVENTS)
    room.applyIntent('play')
    assert.equal(room.currentState().paused, true)
    assert.equal(room.currentState().revision, 0)
  })

  test('play then pause moves the state and bumps the revision', () => {
    const room = roomWithMedia()
    const startRevision = room.currentState().revision

    room.applyIntent('play')
    assert.equal(room.currentState().paused, false)

    room.applyIntent('pause')
    assert.equal(room.currentState().paused, true)
    assert.equal(room.currentState().revision, startRevision + 2)
  })

  test('a redundant pause changes nothing, which is what stops the echo loop', () => {
    const room = roomWithMedia()
    const before = room.currentState().revision
    room.applyIntent('pause')
    assert.equal(room.currentState().revision, before)
  })

  test('a seek within the epsilon is discarded as noise', () => {
    const room = roomWithMedia()
    room.applyIntent('seek', 600)
    const settled = room.currentState().revision
    room.applyIntent('seek', 600.1)
    assert.equal(room.currentState().revision, settled)
  })

  test('toggle flips whatever the current state is', () => {
    const room = roomWithMedia()
    room.applyIntent('toggle')
    assert.equal(room.currentState().paused, false)
    room.applyIntent('toggle')
    assert.equal(room.currentState().paused, true)
  })

  test('loading media resets playback to a paused start', () => {
    const room = roomWithMedia()
    room.applyIntent('play')
    room.applyIntent('seek', 900)
    room.setMedia({ id: 'm2', name: 'b.mkv', sizeBytes: 10, streamPath: '/media/b.mkv', durationSec: null })
    assert.equal(room.currentState().paused, true)
    assert.equal(room.currentState().positionSec, 0)
    assert.equal(room.currentState().mediaId, 'm2')
  })

  test('the first duration report is adopted by the media entry', () => {
    const room = roomWithMedia()
    const peerId = room.join('max', true)
    room.report(peerId, { positionSec: 3, paused: false, durationSec: 5400, driftMs: 12, rttMs: 30 })
    assert.equal(room.currentMedia()?.durationSec, 5400)
  })
})

describe('http and websocket surface', () => {
  let server: RunningServer
  let mediaRoot: string
  let baseUrl: string
  const payload = Buffer.from('0123456789abcdefghij')

  before(async () => {
    mediaRoot = await mkdtemp(join(tmpdir(), 'fluxx-test-'))
    await writeFile(join(mediaRoot, 'sample.mkv'), payload)
    server = await startServer({ port: 0, mediaRoot, uploadBudgetMbps: 15 })
    baseUrl = `http://127.0.0.1:${server.port}`
  })

  after(async () => {
    await server.close()
    await rm(mediaRoot, { recursive: true, force: true })
  })

  test('lists only video files in the media root', async () => {
    const entries = (await (await fetch(`${baseUrl}/api/library`)).json()) as { relPath: string }[]
    assert.deepEqual(
      entries.map((entry) => entry.relPath),
      ['sample.mkv'],
    )
  })

  test('serves the whole file when no range is asked for', async () => {
    const response = await fetch(`${baseUrl}/media/sample.mkv`)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('accept-ranges'), 'bytes')
    assert.equal(await response.text(), payload.toString())
  })

  test('answers a range request with exactly those bytes', async () => {
    const response = await fetch(`${baseUrl}/media/sample.mkv`, { headers: { Range: 'bytes=5-9' } })
    assert.equal(response.status, 206)
    assert.equal(response.headers.get('content-range'), `bytes 5-9/${payload.length}`)
    assert.equal(await response.text(), '56789')
  })

  test('rejects a range past the end of the file', async () => {
    const response = await fetch(`${baseUrl}/media/sample.mkv`, { headers: { Range: 'bytes=999-' } })
    assert.equal(response.status, 416)
  })

  test('refuses a path that climbs out of the media root', async () => {
    const response = await fetch(`${baseUrl}/media/..%2F..%2Fsecret.txt`)
    assert.ok(response.status === 403 || response.status === 404)
  })

  test('an intent from one client reaches every client', async () => {
    await fetch(`${baseUrl}/api/load`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relPath: 'sample.mkv' }),
    })

    const alice = await openClient(baseUrl, 'alice', 'peer')
    const bob = await openClient(baseUrl, 'bob', 'panel')

    const playSeen = Promise.all([alice.nextState(), bob.nextState()])
    alice.send({ t: 'intent', action: 'play' })
    const [aliceState, bobState] = await playSeen

    assert.equal(aliceState.paused, false)
    assert.equal(bobState.paused, false)
    assert.equal(aliceState.revision, bobState.revision)

    alice.close()
    bob.close()
  })

  test('a panel steers the room without joining the roster', async () => {
    const alice = await openClient(baseUrl, 'alice', 'peer')
    const panel = await openClient(baseUrl, 'panneau', 'panel')

    const names = panel.snapshot.peers.map((peer) => peer.name)
    assert.ok(!names.includes('panneau'))

    const paused = alice.nextState()
    panel.send({ t: 'intent', action: 'pause' })
    assert.equal((await paused).paused, true)

    alice.close()
    panel.close()
  })
})

interface TestClient {
  send(message: unknown): void
  nextState(): Promise<{ paused: boolean; revision: number }>
  snapshot: { peers: { name: string }[] }
  close(): void
}

async function openClient(baseUrl: string, name: string, role: 'peer' | 'panel'): Promise<TestClient> {
  const socket = new WebSocket(`${baseUrl.replace('http', 'ws')}/ws`)
  const stateWaiters: ((state: { paused: boolean; revision: number }) => void)[] = []

  const snapshot = await new Promise<{ peers: { name: string }[] }>((resolvePromise) => {
    socket.on('open', () => socket.send(JSON.stringify({ t: 'hello', name, version: PROTOCOL_VERSION, isHost: false, role })))
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString()) as ServerMessage
      if (message.t === 'welcome') resolvePromise(message.room)
      if (message.t === 'state') {
        for (const waiter of stateWaiters.splice(0)) waiter(message.state)
      }
    })
  })

  return {
    snapshot,
    send: (message) => socket.send(JSON.stringify(message)),
    nextState: () => new Promise((resolvePromise) => stateWaiters.push(resolvePromise)),
    close: () => socket.close(),
  }
}
