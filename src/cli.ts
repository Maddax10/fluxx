import { networkInterfaces } from 'node:os'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { listLibrary } from './server/media.ts'
import { startServer } from './server/index.ts'
import { startPeer } from './peer/index.ts'

const DEFAULT_PORT = 7777
const DEFAULT_UPLOAD_MBPS = 15

const USAGE = `
fluxx  watch party auto hébergée

  npm run host  -- --root "D:\films" [--port 7777] [--upload 15] [--name Max]
  npm run join  -- --server http://100.64.0.1:7777 [--name Ami]
  npm run serve -- --root "D:\films"    serveur seul, sans lecteur local
`

async function main(): Promise<void> {
  const command = process.argv[2]
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      root: { type: 'string' },
      port: { type: 'string' },
      upload: { type: 'string' },
      name: { type: 'string' },
      server: { type: 'string' },
      mpv: { type: 'string' },
    },
    allowPositionals: false,
  })

  if (command === 'host' || command === 'serve') {
    const root = values.root ?? process.cwd()
    if (!existsSync(root)) throw new Error(`Dossier introuvable: ${root}`)

    const port = Number(values.port ?? DEFAULT_PORT)
    const uploadBudgetMbps = Number(values.upload ?? DEFAULT_UPLOAD_MBPS)
    const webRoot = resolve('dist/web')

    await startServer({
      port,
      mediaRoot: root,
      uploadBudgetMbps,
      webRoot: existsSync(webRoot) ? webRoot : undefined,
    })

    const library = await listLibrary(root)
    const shareUrl = `http://${preferredAddress()}:${port}`

    console.log(USAGE.trimEnd())
    console.log(`\n  Bibliothèque : ${resolve(root)} (${library.length} fichiers)`)
    console.log(`  Panneau      : ${shareUrl}`)
    console.log(`  Upload déclaré: ${uploadBudgetMbps} Mbps`)
    console.log(`\n  Ton ami lance : npm run join -- --server ${shareUrl}\n`)

    if (command === 'serve') return

    await startPeer({
      serverUrl: `http://127.0.0.1:${port}`,
      name: values.name ?? 'hôte',
      isHost: true,
      mpvBinary: values.mpv,
    })
    return
  }

  if (command === 'join') {
    if (!values.server) throw new Error('--server est requis, par exemple --server http://100.64.0.1:7777')
    await startPeer({
      serverUrl: values.server.replace(/\/$/, ''),
      name: values.name ?? 'invité',
      isHost: false,
      mpvBinary: values.mpv,
    })
    console.log(`Panneau de contrôle : ${values.server}`)
    return
  }

  console.log(USAGE)
  process.exitCode = 1
}

/** Prefers the Tailscale address, since that is the one a peer can reach. */
function preferredAddress(): string {
  const addresses = Object.values(networkInterfaces())
    .flat()
    .filter((entry) => entry && entry.family === 'IPv4' && !entry.internal)
    .map((entry) => entry!.address)

  return addresses.find((address) => address.startsWith('100.')) ?? addresses[0] ?? '127.0.0.1'
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
