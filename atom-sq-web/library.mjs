// The sound catalog for the web page: what can be loaded into the synth, and how to build it.
// Ableton (Live 12 Lite's Core Library): instrument presets (.adv Sampler/Simpler, .adg Instrument Racks) made only of
// Simpler/Sampler (no Operator, Wavetable ... or Max for Live, which only run inside Live), read from their gzipped XML:
// every MultiSamplePart's key/velocity range, root key, detune, volume, start/end and sustain loop; the device's
// transpose, volume and amp envelope. Multisample folders no usable preset plays (Ikembe, Mallet Guitar ...) are added
// from their filenames, tuned by measuring. Built banks are cached in ~/Library/Caches/atom-sq-web/banks.
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { buildBank, measure, midiOf, readSound, SR } from './bank.mjs'

export const CORE = process.env.ABLETON_CORE || '/Applications/Ableton Live 12 Lite.app/Contents/App-Resources/Core Library'
const CACHE = join(homedir(), 'Library', 'Caches', 'atom-sq-web')
const BANKS = join(CACHE, 'banks-v2')
const PREVIEWS = join(CORE, 'Ableton Folder Info', 'Previews')
const NOT_SAMPLES = /<(Operator|UltraAnalog|LoungeLizard|StringStudio|Collision|InstrumentVector|Drift|InstrumentMeld|InstrumentImpulse|MxDevice\w+)[ >]/
const idOf = (s) => createHash('sha1').update(s).digest('hex').slice(0, 10)
const unxml = (s) => s.replace(/&(amp|lt|gt|quot|apos);/g, (m, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[e])
const num = (re, s, d = 0) => { const m = s.match(re); return m ? +m[1] : d }
const manual = (tag, s, d) => num(new RegExp(`<${tag}>[\\s\\S]*?<Manual Value="(-?[\\d.e+-]+)"`), s, d)

async function walk(dir, out = []) {
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = join(dir, e.name)
    if (e.isDirectory()) { if (e.name !== 'Ableton Folder Info') await walk(p, out) } else out.push(p)
  }
  return out
}

// a preset's devices -> zones (absolute files), envelope; null when it needs anything but samples
function parsePreset(xml) {
  if (NOT_SAMPLES.test(xml) || !xml.includes('<MultiSamplePart')) return null
  const zones = []
  let env = null
  for (const dm of xml.matchAll(/<(OriginalSimpler|MultiSampler)[ >]([\s\S]*?)<\/\1>/g)) {
    const dev = dm[2]
    const transpose = manual('TransposeKey', dev, 0) * 100 + manual('TransposeFine', dev, 0)   // cents
    const vp = dev.match(/<VolumeAndPan>([\s\S]*?)<\/VolumeAndPan>/)?.[1] ?? ''
    const devGain = 10 ** (manual('Volume', vp, 0) / 20)
    env ??= { att: Math.max(1, manual('AttackTime', vp, 1)), dec: manual('DecayTime', vp, 600), sus: manual('SustainLevel', vp, 1), rel: Math.min(8000, manual('ReleaseTime', vp, 50)) }   // ms; a longer release only matters in Live
    for (const pm of dev.matchAll(/<MultiSamplePart [^>]*>([\s\S]*?)<\/MultiSamplePart>/g)) {
      const p = pm[1]
      const rel = p.match(/<SampleRef>[\s\S]*?<RelativePath Value="([^"]*)"/)?.[1]
      if (!rel) continue
      const sel = p.match(/<SelectorRange>\s*<Min Value="(\d+)" \/>/)
      if (sel && +sel[1] > 0) continue   // a sample-selector alternative, not the default
      const key = p.match(/<KeyRange>\s*<Min Value="(-?\d+)" \/>\s*<Max Value="(-?\d+)" \/>/)
      const vel = p.match(/<VelocityRange>\s*<Min Value="(\d+)" \/>\s*<Max Value="(\d+)" \/>/)
      const root = p.match(/<RootKey Value="(-?\d+)" \/>\s*<Detune Value="(-?[\d.]+)" \/>/)
      const loop = p.match(/<SustainLoop>\s*<Start Value="(\d+)" \/>\s*<End Value="(\d+)" \/>\s*<Mode Value="(\d)" \/>\s*<Crossfade Value="(\d+)" \/>/)
      const end = num(/<SampleEnd Value="(\d+)" \/>/, p, 0)
      zones.push({
        file: join(CORE, unxml(rel)),
        keyMin: key ? +key[1] : 0, keyMax: key ? +key[2] : 127, velMin: vel ? +vel[1] : 1, velMax: vel ? +vel[2] : 127,
        root: root ? +root[1] : 60, cents: (root ? +root[2] : 0) + transpose,
        gain: num(/<Volume Value="([\d.e+-]+)" \/>/, p, 1) * devGain,
        start: num(/<SampleStart Value="(\d+)" \/>/, p, 0), end: end || undefined,
        loop: loop && +loop[3] > 0 ? { start: +loop[1], end: +loop[2], xf: +loop[4], pingpong: loop[3] === '2' } : undefined,
      })
    }
  }
  const ok = zones.filter((z) => existsSync(z.file))
  return ok.length ? { zones: ok, env: env ?? { att: 0.1, dec: 600, sus: 1, rel: 50 } } : null
}

// a Multisamples folder -> zones from the note in each filename, split halfway between roots, tuned by measuring
async function folderZones(dir) {
  const byRoot = new Map()
  for (const f of (await readdir(dir)).sort()) {
    if (!/\.(aif|aiff|wav)$/i.test(f)) continue
    const m = f.replace(/\.\w+$/, '').match(/([A-G][#b]?(?: ?-?\d))(?: \d+)?$/)
    const root = m && midiOf(m[1])
    if (root !== null && root !== undefined && !byRoot.has(root)) byRoot.set(root, join(dir, f))
  }
  const roots = [...byRoot.keys()].sort((a, b) => a - b), zones = []
  for (const [i, root] of roots.entries()) {
    const { x, rate } = readSound(await readFile(byRoot.get(root)))
    const k = SR / rate, y = new Float32Array(Math.floor(x.length * k))   // rough resample, for measuring only
    for (let j = 0; j < y.length; j++) y[j] = x[Math.floor(j / k)]
    const heard = measure(y), off = heard === null ? 0 : ((heard - root + 6) % 12 + 12) % 12 - 6
    zones.push({
      file: byRoot.get(root), root, cents: -off * 100, gain: 1, trim: true,
      keyMin: i ? Math.floor((roots[i - 1] + root) / 2) + 1 : 0, keyMax: i < roots.length - 1 ? Math.floor((root + roots[i + 1]) / 2) : 127,
      velMin: 1, velMax: 127,
    })
  }
  return zones.length ? { zones, env: { att: 0.5, dec: 60000, sus: 1, rel: 400 } } : null
}

// the catalog: [{ id, name, kind, source, cat, preview, path, type }], cached by the library's modification time
export async function catalog() {
  const coreTime = (await stat(CORE).catch(() => null))?.mtimeMs ?? 0, file = join(CACHE, 'library-v1.json')
  const cached = JSON.parse(await readFile(file, 'utf8').catch(() => 'null'))
  if (cached?.coreTime === coreTime) return cached.items
  const items = [{ id: 'epiano', name: 'E.Piano', kind: 'instrument', source: 'pd', cat: 'Pd', preview: false }]
  const used = new Set()
  const presets = [...await walk(join(CORE, 'Devices', 'Instruments', 'Sampler')), ...await walk(join(CORE, 'Devices', 'Instruments', 'Simpler')),
    ...await walk(join(CORE, 'Racks', 'Instrument Racks'))].filter((p) => /\.ad[vg]$/.test(p))
  for (const p of presets) {
    const parsed = parsePreset(gunzipSync(await readFile(p)).toString('utf8'))
    if (!parsed) continue
    parsed.zones.forEach((z) => used.add(z.file))
    const rel = relative(CORE, p), parts = rel.split('/')
    items.push({
      id: idOf(rel), name: basename(p).replace(/\.ad[vg]$/, ''), kind: 'instrument', source: 'ableton', type: 'preset', path: rel,
      cat: parts.at(-2),
      preview: existsSync(join(PREVIEWS, rel + '.ogg')),
    })
  }
  const ms = join(CORE, 'Samples', 'Multisamples')
  const dirs = new Set((await walk(ms)).filter((f) => /\.(aif|aiff|wav)$/i.test(f) && !f.includes('/Drum Machines/')).map(dirname))
  for (const d of dirs) {
    const files = (await readdir(d)).filter((f) => /\.(aif|aiff|wav)$/i.test(f))
    if (files.some((f) => used.has(join(d, f)))) continue   // a preset already plays it, with Ableton's own mapping
    const rel = relative(CORE, d)
    items.push({ id: idOf(rel), name: basename(d), kind: 'instrument', source: 'ableton', type: 'folder', path: rel, cat: 'Multisamples', preview: false })
  }
  items.sort((a, b) => (a.source === 'pd' ? -1 : b.source === 'pd' ? 1 : a.cat.localeCompare(b.cat) || a.name.localeCompare(b.name)))
  await mkdir(CACHE, { recursive: true })
  await writeFile(file, JSON.stringify({ coreTime, items }))
  return items
}

export const previewPath = (item) => item.preview && join(PREVIEWS, item.path + '.ogg')

// build (or reuse) the bank for an item -> { wav, map, env, seconds }
export async function bank(item) {
  const base = join(BANKS, item.id), meta = base + '.json'
  const done = JSON.parse(await readFile(meta, 'utf8').catch(() => 'null'))
  if (done) return done
  const parsed = item.type === 'preset'
    ? parsePreset(gunzipSync(await readFile(join(CORE, item.path))).toString('utf8'))
    : await folderZones(join(CORE, item.path))
  if (!parsed) throw new Error(`${item.name} has no playable samples`)
  await mkdir(BANKS, { recursive: true })
  const { seconds } = await buildBank(parsed.zones, 0, base)
  const out = { wav: base + '.wav', map: base + '-map.txt', env: parsed.env, seconds }
  await writeFile(meta, JSON.stringify(out))
  return out
}
