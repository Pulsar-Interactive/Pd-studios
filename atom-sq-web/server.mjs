// Web page for the ATOM SQ (atom-sq-synth.pd). No dependencies: `node atom-sq-web/server.mjs`, then open http://localhost:9021
// Starts Pd without a window (--gui keeps the window, --no-pd connects to a Pd you started yourself).
// Talks to [atom-sq-web] over TCP (FUDI) on port 9020, and to the page over SSE + POST.
import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { midiToQlist } from './midi.mjs'
import { bank, catalog, previewPath } from './library.mjs'

const PD_PORT = +process.env.PD_PORT || 9020
const WEB_PORT = +process.env.WEB_PORT || 9021
const PD_BIN = process.env.PD_BIN || '/usr/local/bin/pd'
const PATCH = process.env.PATCH || 'atom-sq-synth.pd'
const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const songsDir = join(repo, 'songs')                                 // drop .mid files here
const cacheDir = join(homedir(), 'Library', 'Caches', 'atom-sq-web')  // their qlists
const stateFile = process.env.ATOM_SQ_STATE || join(homedir(), 'Library', 'Application Support', 'atom-sq-web', 'state.json')   // favourites, last sound

// Pd starts only once the page's port is ours (a second copy must not leave a Pd behind), and goes when we go
let pdProc = null
function startPd() {
  if (process.argv.includes('--no-pd')) return
  const args = process.argv.includes('--gui') ? [PATCH] : ['-nogui', PATCH]
  // The show bus: BlackHole 16ch 1/2, where TouchDesigner listens and a Loopback monitor feeds the speakers.
  // ATOM_SQ_OUT= (empty) plays on Pd's default output instead.
  const out = process.env.ATOM_SQ_OUT ?? 'BlackHole 16ch'
  if (out) args.unshift('-audioaddoutdev', `Core Audio: ${out}`, '-outchannels', '2')
  pdProc = spawn(PD_BIN, args, { cwd: repo, stdio: ['ignore', 'inherit', 'inherit'] })
  pdProc.on('exit', (code) => { console.log(`Pd exited (${code})`); pdProc = null })
}
const quit = () => process.exit()
process.on('exit', () => pdProc?.kill())
process.on('SIGINT', quit)
process.on('SIGTERM', quit)
process.on('SIGHUP', quit)   // the terminal window closed

// the songs: Clair de Lune (the one Pd loads by itself), then every .mid in songs/, turned into a qlist when new or changed
async function listSongs() {
  const list = [{ name: 'Clair de Lune', file: 'clair-de-lune.txt' }]
  const mids = (await readdir(songsDir).catch(() => [])).filter((f) => /\.midi?$/i.test(f)).sort((a, b) => a.localeCompare(b))
  await mkdir(cacheDir, { recursive: true })
  for (const f of mids) {
    const name = basename(f).replace(/\.midi?$/i, ''), slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'song'
    const src = join(songsDir, f), file = join(cacheDir, `${slug}.txt`)   // no spaces: Pd gets the path as one atom
    try {
      const [a, b] = await Promise.all([stat(src), stat(file).catch(() => null)])
      if (!b || b.mtimeMs < a.mtimeMs) await writeFile(file, midiToQlist(await readFile(src)))
      list.push({ name, file })
    } catch (err) { console.log(`Skipping ${f}: ${err.message}`) }
  }
  return list
}

// the score, for the falling notes: a qlist of "DELAY sq-auto NOTE VEL HAND;" (VEL 0 = off)
async function readScore(file) {
  const notes = [], held = {}
  let t = 0
  for (const line of (await readFile(resolve(repo, file), 'utf8')).split(';')) {
    const [d, sel, p, v, h] = line.trim().split(/\s+/)
    if (sel !== 'sq-auto') continue
    t += +d
    if (+v > 0) { (held[p] ??= []).push(notes.length); notes.push([+p, t, t, +h, +v]) }
    else if (held[p]?.length) notes[held[p].shift()][2] = t
  }
  return notes   // [pitch, start ms, end ms, hand (0 right, 1 left), velocity]
}
let songs = await listSongs(), cur = 0, score = JSON.stringify(await readScore(songs[0].file))
const songInfo = () => ({ songs: songs.map((x) => x.name), song: cur })

// choose a song: Pd stops and loads it, the SQ screen shows its name, the page gets its notes
async function choose(i) {
  songs = await listSongs()
  cur = Math.max(0, Math.min(songs.length - 1, i))
  score = JSON.stringify(await readScore(songs[cur].file))
  const label = ('PLAY = ' + songs[cur].name.normalize('NFD').replace(/[^\x20-\x7e]/g, '')).slice(0, 21)
  toPd(`sq-song-name ${[...label].map((c) => c.charCodeAt(0)).join(' ')}`)
  toPd(`sq-load ${songs[cur].file}`)
  broadcast(songInfo())
}

// sounds: the catalog (library.mjs), the favourites (the first five are also the SQ's INSTRUMENT buttons 2-3 and
// INST 2/2), and the loaded one. A sampled sound loads into the slot not in use, then new notes play it while notes
// already sounding finish on the old one. The newest choice wins if several come while one is building.
const items = await catalog()
let { favs = [], sound = 'epiano' } = JSON.parse(await readFile(stateFile, 'utf8').catch(() => '{}'))
favs = favs.filter((id) => items.some((i) => i.id === id))
if (!items.some((i) => i.id === sound)) sound = 'epiano'
let slot = 0, want = null, loading = null
const save = () => mkdir(dirname(stateFile), { recursive: true }).then(() => writeFile(stateFile, JSON.stringify({ favs, sound })))
const codes = (t) => [...t.normalize('NFD').replace(/[^\x20-\x7e]/g, '')].map((c) => c.charCodeAt(0)).join(' ')
const instNum = (id) => (id === 'epiano' ? 0 : favs.indexOf(id) >= 0 && favs.indexOf(id) < 5 ? favs.indexOf(id) + 1 : 6)
const soundInfo = () => ({ sound, favs, loading })
function sendLabels() {   // INST 1/2 buttons 2-3, INST 2/2 buttons 1-3
  ;[[2, 10], [4, 10], [0, 11], [2, 11], [4, 11]].forEach(([field, view], k) => {
    const name = items.find((i) => i.id === favs[k])?.name ?? '-'
    toPd(`sq-label-${field}-${view} ${codes(name.toUpperCase().slice(0, 8))}`)
  })
  toPd('sq-page-redraw bang')
}
async function loadSound(id) {
  want = id
  if (loading) return            // the running load picks up `want` when it ends
  while (want !== null) {
    const item = items.find((i) => i.id === want)
    want = null
    if (!item || !pd) break
    try {
      if (item.id !== 'epiano') {
        loading = item.id; broadcast(soundInfo())
        const b = await bank(item)
        if (want !== null) continue   // a newer choice came while building
        slot = slot === 1 ? 2 : 1
        const e = b.env
        toPd(`sq-slot-load ${slot} ${e.att} ${e.dec} ${e.sus} ${e.rel} ${b.wav} ${b.map}`)
      }
      sound = item.id
      toPd(`sq-inst-set ${instNum(sound)}`)
      toPd(`sq-popup ${codes(item.name.toUpperCase().slice(0, 21))}`)
      save()
    } catch (err) {
      console.log(`Can't load ${item.name}: ${err.message}`)
      broadcast({ error: `Can't load ${item.name}: ${err.message}` })
    }
  }
  loading = null
  broadcast(soundInfo())
}

const clients = new Set()
const broadcast = (msg) => { const s = `data: ${JSON.stringify(msg)}\n\n`; for (const c of clients) c.write(s) }
let pd = null, last = ''
const toPd = (msg) => pd?.write(msg + ';\n')

function connectPd() {
  const s = net.connect(PD_PORT, '127.0.0.1')
  let buf = ''
  s.setEncoding('utf8')
  s.on('connect', () => {
    pd = s; slot = 0
    console.log('Pd connected'); broadcast({ pd: 1 })
    choose(cur); sendLabels(); loadSound(sound)
  })
  s.on('data', (d) => {
    const parts = (buf + d).split(';')
    buf = parts.pop()
    for (const part of parts) {
      const [key, ...v] = part.trim().split(/\s+/)
      if (key === 'state') { const j = v.join(' '); if (j !== last) { last = j; broadcast({ state: v.map(Number) }) } }
      else if (key === 'key') broadcast({ key: v.map(Number) })
      else if (key === 'dial' && last.startsWith('0 ') && +v[0]) choose(cur + Math.sign(+v[0]))   // stopped: the dial picks the song
      else if (key === 'inst') { const n = +v[0]; if (n === 0) loadSound('epiano'); else if (favs[n - 1]) loadSound(favs[n - 1]) }   // the SQ's buttons
    }
  })
  s.on('error', () => {})
  s.on('close', () => {
    if (pd === s) { pd = null; last = ''; broadcast({ pd: 0 }); console.log('Pd disconnected, retrying') }
    setTimeout(connectPd, 300)
  })
}
connectPd()

// what the page may send: the same messages the SQ makes
const allowed = [
  /^sq-(play|stop|song|edit) 127$/,
  /^sq-strip \d{1,5}$/,
  /^sq-do-(speed|vol) -?\d{1,3}$/,
  /^sq-do-hand [012]$/,
  /^sq-(water|echo) \d{1,3}$/,
  /^sq-key \d{1,3} \d{1,3}$/,
]
// only this Mac or a device on the Wi-Fi using its address: refuse other websites (cross-site requests, DNS rebinding)
const hostOk = (host = '') => /^(localhost|127\.0\.0\.1|\[::1\]|\d+\.\d+\.\d+\.\d+|[\w-]+\.local)(:\d+)?$/.test(host)
const originOk = (req) => {
  const o = req.headers.origin
  if (!o) return true
  try { return new URL(o).host === req.headers.host } catch { return false }
}
const readBody = (req) => new Promise((ok) => { let b = ''; req.on('data', (c) => { b += c }); req.on('end', () => ok(b)) })

http.createServer(async (req, res) => {
  if (!hostOk(req.headers.host) || (req.method === 'POST' && !originOk(req))) return res.writeHead(403).end()
  let url
  try { url = new URL('http://x' + req.url) } catch { return res.writeHead(400).end() }
  try {
    if (url.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      songs = await listSongs()   // new files show up when the page opens
      res.write(`data: ${JSON.stringify({ pd: pd ? 1 : 0, state: last ? last.split(' ').map(Number) : null, ...songInfo(), ...soundInfo() })}\n\n`)
      clients.add(res)
      req.on('close', () => clients.delete(res))
    } else if (url.pathname === '/score') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(score)
    } else if (req.method === 'POST' && url.pathname === '/song') {
      const i = +(await readBody(req))
      if (!pd || !Number.isInteger(i)) return res.writeHead(400).end()
      await choose(i)
      res.writeHead(204).end()
    } else if (url.pathname === '/library') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(items))
    } else if (url.pathname === '/preview') {
      const file = previewPath(items.find((i) => i.id === url.searchParams.get('id')) ?? {})
      if (!file) return res.writeHead(404).end()
      res.writeHead(200, { 'content-type': 'audio/ogg', 'cache-control': 'max-age=86400' }).end(await readFile(file))
    } else if (req.method === 'POST' && url.pathname === '/sound') {
      const id = (await readBody(req)).trim()
      if (!pd || !items.some((i) => i.id === id)) return res.writeHead(400).end()
      loadSound(id)
      res.writeHead(202).end()
    } else if (req.method === 'POST' && url.pathname === '/fav') {   // toggles
      const id = (await readBody(req)).trim()
      if (!items.some((i) => i.id === id && i.id !== 'epiano')) return res.writeHead(400).end()
      favs = favs.includes(id) ? favs.filter((f) => f !== id) : [...favs, id]
      save(); sendLabels(); toPd(`sq-inst-set ${instNum(sound)}`)
      broadcast(soundInfo())
      res.writeHead(204).end()
    } else if (req.method === 'POST' && url.pathname === '/cmd') {
      const body = (await readBody(req)).trim()
      const ok = pd && allowed.some((re) => re.test(body))
      if (ok) toPd(body)
      res.writeHead(ok ? 204 : 400).end()
    } else if (/^\/(favicon\.svg|fonts\/[\w-]+\.woff2)$/.test(url.pathname)) {   // shared with the DJ page
      const type = url.pathname.endsWith('.svg') ? 'image/svg+xml' : 'font/woff2'
      const body = await readFile(join(repo, 'ddj-web', url.pathname))
      res.writeHead(200, { 'content-type': type, 'cache-control': 'max-age=86400' }).end(body)
    } else if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(await readFile(join(repo, 'atom-sq-web', 'index.html')))
    } else res.writeHead(404).end()
  } catch { res.headersSent ? res.end() : res.writeHead(404).end() }
}).on('error', (err) => { console.log(`Can't serve the page: ${err.message}`); process.exit(1) })
  .listen(WEB_PORT, () => { console.log(`ATOM SQ page on http://localhost:${WEB_PORT}`); startPd() })
