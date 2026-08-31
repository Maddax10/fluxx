import { useMemo, useState, type ReactNode } from 'react'
import { averageBitrateMbps, type PeerInfo } from '../../src/shared/protocol.ts'
import { useRoom, type LibraryEntry } from './useRoom.ts'

export function App() {
  const room = useRoom()
  const snapshot = room.room
  const media = snapshot?.media ?? null
  const duration = media?.durationSec ?? 0

  return (
    <div className="mx-auto flex min-h-full max-w-6xl flex-col gap-4 p-4 sm:p-6">
      <Header connected={room.connected} />

      <div className="grid gap-4 lg:grid-cols-[1.15fr_1fr]">
        <div className="flex flex-col gap-4">
          <Panel title="Lecture">
            {media ? (
              <>
                <p className="truncate text-lg font-medium text-slate-100">{media.name}</p>
                <BitrateNotice
                  sizeBytes={media.sizeBytes}
                  durationSec={media.durationSec}
                  budgetMbps={snapshot?.uploadBudgetMbps ?? 0}
                />
                <Transport
                  paused={snapshot?.state.paused ?? true}
                  positionSec={room.positionSec}
                  durationSec={duration}
                  onToggle={room.toggle}
                  onSeek={room.seek}
                  onResync={room.resync}
                />
              </>
            ) : (
              <p className="text-sm text-slate-400">Choisis un fichier dans la bibliothèque.</p>
            )}
          </Panel>

          <Panel title="Lecteurs">
            <PeerList peers={snapshot?.peers ?? []} />
          </Panel>
        </div>

        <div className="flex flex-col gap-4">
          <Panel title="Bibliothèque">
            <Library entries={room.library} currentName={media?.name} onPick={room.load} />
          </Panel>

          <Panel title="Chat">
            <Chat messages={room.chat} onSend={room.say} />
          </Panel>
        </div>
      </div>
    </div>
  )
}

function Header({ connected }: { connected: boolean }) {
  return (
    <header className="flex items-center justify-between">
      <h1 className="text-xl font-semibold tracking-tight text-slate-100">fluxx</h1>
      <span className="flex items-center gap-2 text-sm text-slate-400">
        <span className={`size-2 rounded-full ${connected ? 'bg-emerald-400' : 'bg-rose-500'}`} aria-hidden="true" />
        {connected ? 'connecté' : 'hors ligne'}
      </span>
    </header>
  )
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-[var(--color-edge)] bg-[var(--color-surface-raised)] p-4">
      <h2 className="mb-3 text-xs font-semibold uppercase tracking-wider text-slate-400">{title}</h2>
      <div className="flex flex-col gap-3">{children}</div>
    </section>
  )
}

function BitrateNotice({
  sizeBytes,
  durationSec,
  budgetMbps,
}: {
  sizeBytes: number
  durationSec: number | null
  budgetMbps: number
}) {
  const bitrate = averageBitrateMbps(sizeBytes, durationSec)
  const sizeLabel = `${(sizeBytes / 1024 ** 3).toFixed(2)} Go`

  if (bitrate === null) {
    return <p className="text-sm text-slate-400">{sizeLabel}, débit inconnu tant que la durée n a pas été lue</p>
  }

  const tone =
    bitrate > budgetMbps ? 'text-rose-300' : bitrate > budgetMbps * 0.8 ? 'text-amber-300' : 'text-emerald-300'

  return (
    <p className={`text-sm ${tone}`}>
      {sizeLabel}, {bitrate.toFixed(1)} Mbps sur {budgetMbps} Mbps disponibles
      {bitrate > budgetMbps ? ', buffering probable' : ''}
    </p>
  )
}

function Transport({
  paused,
  positionSec,
  durationSec,
  onToggle,
  onSeek,
  onResync,
}: {
  paused: boolean
  positionSec: number
  durationSec: number
  onToggle: () => void
  onSeek: (target: number) => void
  onResync: () => void
}) {
  return (
    <>
      <input
        type="range"
        min={0}
        max={Math.max(durationSec, 1)}
        step={1}
        value={Math.min(positionSec, durationSec || positionSec)}
        onChange={(event) => onSeek(Number(event.target.value))}
        className="w-full accent-emerald-400"
        aria-label="Position de lecture"
      />
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={onToggle}
          className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-emerald-400"
        >
          {paused ? 'Lecture' : 'Pause'}
        </button>
        <button
          type="button"
          onClick={onResync}
          className="rounded-lg border border-[var(--color-edge)] px-3 py-2 text-sm text-slate-300 hover:border-slate-500"
        >
          Resynchroniser
        </button>
        <span className="ml-auto font-mono text-sm text-slate-400">
          {formatTime(positionSec)} / {durationSec ? formatTime(durationSec) : '--:--'}
        </span>
      </div>
    </>
  )
}

function PeerList({ peers }: { peers: PeerInfo[] }) {
  if (peers.length === 0) return <p className="text-sm text-slate-400">Aucun lecteur connecté.</p>

  return (
    <ul className="flex flex-col gap-2">
      {peers.map((peer) => (
        <li key={peer.id} className="flex items-center gap-3 text-sm">
          <span className="truncate text-slate-200">{peer.name}</span>
          {peer.isHost && <span className="rounded bg-slate-700 px-1.5 py-0.5 text-xs text-slate-300">hôte</span>}
          <span className="ml-auto font-mono text-xs text-slate-400">
            {peer.rttMs === null ? '--' : `${peer.rttMs} ms`}
          </span>
          <span className={`w-20 text-right font-mono text-xs ${driftTone(peer.driftMs)}`}>
            {peer.driftMs === null ? '--' : `${peer.driftMs > 0 ? '+' : ''}${peer.driftMs} ms`}
          </span>
        </li>
      ))}
    </ul>
  )
}

function Library({
  entries,
  currentName,
  onPick,
}: {
  entries: LibraryEntry[]
  currentName?: string
  onPick: (relPath: string) => void
}) {
  const [query, setQuery] = useState('')
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const matches = needle ? entries.filter((entry) => entry.relPath.toLowerCase().includes(needle)) : entries
    return matches.slice(0, 200)
  }, [entries, query])

  return (
    <>
      <input
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={`Filtrer ${entries.length} fichiers`}
        className="w-full rounded-lg border border-[var(--color-edge)] bg-[var(--color-surface)] px-3 py-2 text-sm outline-none focus:border-emerald-500"
      />
      <ul className="max-h-72 overflow-y-auto">
        {filtered.map((entry) => (
          <li key={entry.relPath}>
            <button
              type="button"
              onClick={() => void onPick(entry.relPath)}
              className={`flex w-full items-baseline gap-3 rounded px-2 py-1.5 text-left text-sm hover:bg-slate-700/40 ${
                entry.name === currentName ? 'text-emerald-300' : 'text-slate-300'
              }`}
            >
              <span className="truncate">{entry.relPath}</span>
              <span className="ml-auto shrink-0 font-mono text-xs text-slate-500">
                {(entry.sizeBytes / 1024 ** 3).toFixed(1)} Go
              </span>
            </button>
          </li>
        ))}
      </ul>
    </>
  )
}

function Chat({
  messages,
  onSend,
}: {
  messages: { from: string; text: string; atServerTimeMs: number }[]
  onSend: (text: string) => void
}) {
  const [draft, setDraft] = useState('')

  return (
    <>
      <ul className="flex max-h-48 flex-col gap-1 overflow-y-auto text-sm">
        {messages.map((message) => (
          <li key={`${message.atServerTimeMs}-${message.from}`}>
            <span className="text-slate-500">{message.from}</span>{' '}
            <span className="text-slate-200">{message.text}</span>
          </li>
        ))}
      </ul>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          if (!draft.trim()) return
          onSend(draft)
          setDraft('')
        }}
        className="flex gap-2"
      >
        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Message"
          className="flex-1 rounded-lg border border-[var(--color-edge)] bg-[var(--color-surface)] px-3 py-2 text-sm outline-none focus:border-emerald-500"
        />
        <button type="submit" className="rounded-lg border border-[var(--color-edge)] px-3 text-sm text-slate-300">
          Envoyer
        </button>
      </form>
    </>
  )
}

function driftTone(driftMs: number | null): string {
  if (driftMs === null) return 'text-slate-500'
  const magnitude = Math.abs(driftMs)
  if (magnitude > 1000) return 'text-rose-300'
  if (magnitude > 150) return 'text-amber-300'
  return 'text-emerald-300'
}

function formatTime(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds))
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rest = seconds % 60
  const pad = (value: number) => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${pad(minutes)}:${pad(rest)}`
}
