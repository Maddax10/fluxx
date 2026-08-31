import { useCallback, useEffect, useRef, useState } from 'react'
import {
  PROTOCOL_VERSION,
  SYNC,
  expectedPositionSec,
  type ChatMessage,
  type ClientMessage,
  type RoomSnapshot,
  type ServerMessage,
} from '../../src/shared/protocol.ts'

export interface LibraryEntry {
  relPath: string
  name: string
  sizeBytes: number
}

const MAX_CHAT_HISTORY = 200
const POSITION_TICK_MS = 250

export function useRoom() {
  const socketRef = useRef<WebSocket | null>(null)
  const offsetRef = useRef(0)
  const [connected, setConnected] = useState(false)
  const [room, setRoom] = useState<RoomSnapshot | null>(null)
  const [chat, setChat] = useState<ChatMessage[]>([])
  const [library, setLibrary] = useState<LibraryEntry[]>([])
  const [positionSec, setPositionSec] = useState(0)

  const send = useCallback((message: ClientMessage) => {
    const socket = socketRef.current
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
  }, [])

  useEffect(() => {
    let disposed = false
    let reconnectTimer: number | undefined

    const open = () => {
      const url = new URL('/ws', window.location.origin)
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      const socket = new WebSocket(url)
      socketRef.current = socket

      socket.onopen = () => {
        setConnected(true)
        send({ t: 'hello', name: 'panneau', version: PROTOCOL_VERSION, isHost: false, role: 'panel' })
        send({ t: 'clock-ping', clientTimeMs: Date.now() })
      }

      socket.onmessage = (event: MessageEvent<string>) => {
        let message: ServerMessage
        try {
          message = JSON.parse(event.data) as ServerMessage
        } catch {
          return
        }

        switch (message.t) {
          case 'welcome':
            offsetRef.current = message.serverTimeMs - Date.now()
            setRoom(message.room)
            break
          case 'clock-pong':
            offsetRef.current = message.serverTimeMs - (message.clientTimeMs + Date.now()) / 2
            break
          case 'state':
            setRoom((previous) => (previous ? { ...previous, state: message.state } : previous))
            break
          case 'roster':
            setRoom((previous) => (previous ? { ...previous, peers: message.peers } : previous))
            break
          case 'media':
            setRoom((previous) => (previous ? { ...previous, media: message.media } : previous))
            break
          case 'chat':
            setChat((previous) => [...previous, message.message].slice(-MAX_CHAT_HISTORY))
            break
          case 'error':
            break
        }
      }

      socket.onclose = () => {
        setConnected(false)
        if (!disposed) reconnectTimer = window.setTimeout(open, 2000)
      }
    }

    open()
    const clockTimer = window.setInterval(
      () => send({ t: 'clock-ping', clientTimeMs: Date.now() }),
      SYNC.clockPingIntervalMs,
    )

    return () => {
      disposed = true
      window.clearInterval(clockTimer)
      window.clearTimeout(reconnectTimer)
      socketRef.current?.close()
    }
  }, [send])

  useEffect(() => {
    const timer = window.setInterval(() => {
      setRoom((current) => {
        if (current) setPositionSec(expectedPositionSec(current.state, Date.now() + offsetRef.current))
        return current
      })
    }, POSITION_TICK_MS)
    return () => window.clearInterval(timer)
  }, [])

  const refreshLibrary = useCallback(async () => {
    const response = await fetch('/api/library')
    setLibrary((await response.json()) as LibraryEntry[])
  }, [])

  useEffect(() => {
    void refreshLibrary()
  }, [refreshLibrary])

  const load = useCallback(async (relPath: string) => {
    await fetch('/api/load', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relPath }),
    })
  }, [])

  return {
    connected,
    room,
    chat,
    library,
    positionSec,
    load,
    refreshLibrary,
    toggle: () => send({ t: 'intent', action: 'toggle' }),
    seek: (target: number) => send({ t: 'intent', action: 'seek', positionSec: target }),
    resync: () => send({ t: 'resync' }),
    say: (text: string) => send({ t: 'chat', text }),
  }
}
