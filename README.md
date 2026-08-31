# fluxx

Self-hosted watch party. One machine serves a video file straight off its disk,
every participant plays it in mpv, and playback stays in sync. Anyone in the
room can play, pause or seek, and the host can be either side.

Built because Plex deprecated Watch Together in February 2025 and, since April
2025, remote playback of your own personal media requires a paid plan.

## How it works

```
HOST                                     GUEST

film.mkv
   |
[ HTTP + Range ] ------------------->  [ mpv / mpv.net ]
   |                                          |
[ mpv / mpv.net ]                             |
   |  JSON IPC                     JSON IPC   |
   +--------- [ sync server ] <---------------+
                     |
              control panel (React)
              reachable from any device on the tailnet
```

Three deliberate choices keep the codebase small:

- **No transcoding.** Bytes leave the disk untouched, so the host CPU only does
  disk reads and TCP. Codec support is mpv's problem, and mpv supports
  everything.
- **No embedded player.** mpv is driven over its JSON IPC socket instead of
  being rendered inside an app window, which sidesteps the native surface
  compositing problem on Windows.
- **One authoritative state.** Peers mirror the server's playback state rather
  than negotiating with each other, so corrections cannot oscillate.

## Requirements

- Node.js 20 or later
- [mpv](https://mpv.io) or [mpv.net](https://github.com/mpvnet-player/mpv.net)
  on both machines (`winget install mpvnet`)
- A network path between the machines. [Tailscale](https://tailscale.com) is the
  path of least resistance: it gives each machine a stable `100.x.y.z` address
  with no port forwarding.

## Setup

```sh
npm install
npm run build          # builds the control panel into dist/web
```

## Usage

On the host:

```sh
npm run host -- --root "D:\films" --upload 15
```

It prints the URL to share. On the other machine:

```sh
npm run join -- --server http://100.64.0.1:7777
```

Open the printed URL in a browser, on the host, the guest, or a phone on the
same tailnet. The panel lists the library, drives playback, shows each peer's
drift, and carries a text chat.

To run the host without a local player, for instance on a machine with no
screen:

```sh
npm run serve -- --root "D:\films"
```

### Options

| Flag | Applies to | Default | Meaning |
| --- | --- | --- | --- |
| `--root` | host, serve | cwd | Directory scanned for video files |
| `--port` | host, serve | 7777 | HTTP and WebSocket port |
| `--upload` | host, serve | 15 | Upload ceiling in Mbps, used for the bitrate warning |
| `--server` | join | required | Host URL, as printed by the host |
| `--name` | host, join | role name | Name shown in the roster |
| `--mpv` | host, join | auto | Path to the mpv binary, overrides `FLUXX_MPV` |

## Staying in sync

Each peer aligns its clock to the server with an NTP style ping, keeping the
lowest round trip sample to reject jitter. Without this step a clock skew reads
as a playback drift.

Corrections are then graded by size:

| Drift | Correction |
| --- | --- |
| under 150 ms | none, the streams are close enough |
| 150 ms to 1 s | playback speed nudged by up to 10 %, inaudible |
| over 1 s | seek, which a viewer would notice anyway but is already noticing |

## Bandwidth

Direct play needs the host upload to exceed the file's average bitrate. The
panel computes it once mpv reports the duration and warns before the file
starves the link:

| Source | Typical bitrate |
| --- | --- |
| 1080p web encode | 5 to 10 Mbps |
| 1080p Blu-ray remux | 20 to 40 Mbps |
| 4K remux | 50 to 100 Mbps |

A file above the declared `--upload` budget will buffer. Transcoding is the
answer, and it is not implemented yet.

## Limitations

- No transcoding. A file heavier than the uplink will stall.
- No authentication. Anyone who can reach the port can browse the media root and
  control playback, which is why the tailnet is the intended boundary.
- Subtitle track and audio track selection are not synchronized.
- SyncPlay style file hash matching is not implemented, so both ends always
  stream from the host rather than using a local copy.

## Development

```sh
npm run serve -- --root "D:\films"   # API and media on :7777
npm run web                          # panel with hot reload on :5173
npm test                             # node:test suite
npm run typecheck
```
