// Builds one sampled instrument for sample-voice.pd from zones (an Ableton preset's MultiSampleParts, or a folder of
// samples named by note; see library.mjs). Writes BASE.wav and BASE-map.txt:
//   BASE.wav      every zone's sample back to back, mono float, 44.1 kHz; sustain loops baked in, up to MAX_S
//   BASE-map.txt  VB x 128 lines "START LENGTH SPEED GAIN;": velocity bucket b (velocities 8b..8b+7) x MIDI note ->
//                 the zone that plays it: where it starts in BASE.wav, its length (frames), playback speed, gain.
// Readers handle AIFF (incl. AIFF-C 'sowt' little-endian, as Ableton's synth multisamples are) and WAV, any rate.
import { readFile, writeFile } from 'node:fs/promises'

export const SR = 44100, VB = 16
const MAX_S = 6, FADE_S = 0.3

// AIFF: COMM (channels, frames, bits, rate) and SSND; big-endian PCM, or little-endian for AIFF-C 'sowt'. -> mono
function readAiff(buf) {
  if (buf.toString('latin1', 0, 4) !== 'FORM') throw new Error('not AIFF')
  let ch = 0, frames = 0, bits = 0, rate = SR, data = null, le = false, fl = false
  for (let i = 12; i + 8 <= buf.length;) {
    const id = buf.toString('latin1', i, i + 4), len = buf.readUInt32BE(i + 4)
    if (id === 'COMM') {
      ch = buf.readUInt16BE(i + 8); frames = buf.readUInt32BE(i + 10); bits = buf.readUInt16BE(i + 14); rate = ext80(buf, i + 16)
      if (len >= 22) {
        const c = buf.toString('latin1', i + 26, i + 30)
        if (c === 'sowt') le = true
        else if (c === 'fl32' || c === 'FL32') fl = true
        else if (c !== 'NONE' && c !== 'twos') throw new Error(`AIFF-C ${c} is not supported`)
      }
    }
    if (id === 'SSND') data = buf.subarray(i + 16 + buf.readUInt32BE(i + 8), i + 8 + len)
    i += 8 + len + (len & 1)
  }
  if (!data) throw new Error('no audio data')
  const bps = bits / 8, out = new Float32Array(frames)
  const rd = fl ? (o) => data.readFloatBE(o)
    : bits === 16 ? (o) => (le ? data.readInt16LE(o) : data.readInt16BE(o)) / 32768
    : bits === 24 ? (o) => (le ? data.readIntLE(o, 3) : data.readIntBE(o, 3)) / 8388608
    : bits === 32 ? (o) => (le ? data.readInt32LE(o) : data.readInt32BE(o)) / 2147483648
    : bits === 8 ? (o) => data.readInt8(o) / 128 : null
  if (!rd) throw new Error(`unsupported AIFF (${bits} bit)`)
  for (let f = 0; f < frames; f++) { let s = 0; for (let c = 0; c < ch; c++) s += rd((f * ch + c) * bps); out[f] = s / ch }
  return { x: out, rate }
}
// WAV: fmt (PCM 8/16/24/32, float 32, or extensible) and data, little-endian. -> mono
function readWav(buf) {
  let ch = 1, rate = SR, bits = 16, fmt = 1, data = null
  for (let i = 12; i + 8 <= buf.length;) {
    const id = buf.toString('latin1', i, i + 4), len = buf.readUInt32LE(i + 4)
    if (id === 'fmt ') {
      fmt = buf.readUInt16LE(i + 8); ch = buf.readUInt16LE(i + 10); rate = buf.readUInt32LE(i + 12); bits = buf.readUInt16LE(i + 22)
      if (fmt === 0xfffe) fmt = buf.readUInt16LE(i + 32)   // WAVE_FORMAT_EXTENSIBLE: the real format is in the sub-format GUID
    }
    if (id === 'data') data = buf.subarray(i + 8, Math.min(buf.length, i + 8 + len))
    i += 8 + len + (len & 1)
  }
  if (!data) throw new Error('no audio data')
  const bps = bits / 8, frames = Math.floor(data.length / bps / ch), out = new Float32Array(frames)
  const rd = fmt === 3 ? (o) => data.readFloatLE(o)
    : bits === 16 ? (o) => data.readInt16LE(o) / 32768 : bits === 24 ? (o) => data.readIntLE(o, 3) / 8388608
    : bits === 32 ? (o) => data.readInt32LE(o) / 2147483648 : bits === 8 ? (o) => (data[o] - 128) / 128 : null
  if (!rd) throw new Error(`unsupported WAV (${bits} bit)`)
  for (let f = 0; f < frames; f++) { let s = 0; for (let c = 0; c < ch; c++) s += rd((f * ch + c) * bps); out[f] = s / ch }
  return { x: out, rate }
}
const ext80 = (b, o) => { const e = b.readUInt16BE(o) & 0x7fff, m = b.readUInt32BE(o + 2) * 2 ** 32 + b.readUInt32BE(o + 6); return m * 2 ** (e - 16383 - 63) }
export const readSound = (buf) => (buf.toString('latin1', 0, 4) === 'RIFF' ? readWav(buf) : readAiff(buf))

function toSR(x, rate) {
  if (Math.round(rate) === SR) return x
  const n = Math.floor(x.length * SR / rate), res = new Float32Array(n)   // linear resampling is fine here
  for (let i = 0; i < n; i++) { const t = i * rate / SR, k = Math.floor(t), fr = t - k; res[i] = x[k] * (1 - fr) + (x[k + 1] ?? 0) * fr }
  return res
}

// "C3" (Ableton: C3 = 60), "C#-1", "Bb0" -> MIDI note. A space is a lost minus: Ableton's "A# 1" is A#-1
const NOTE = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }
export const midiOf = (n) => {
  const m = n.trim().replace(/ (\d)$/, '-$1').match(/^([A-G])([#b]?)(-?\d)$/)
  return m ? NOTE[m[1]] + ({ '#': 1, b: -1 }[m[2]] ?? 0) + (+m[3] + 2) * 12 : null
}

// pitch by YIN (cumulative mean normalized difference) on 0.15 s + 4096 frames, as a MIDI note (x at SR)
export function measure(x) {
  const a = Math.round(0.15 * SR), W = 4096, maxLag = 2200
  if (x.length < a + W + maxLag) return null
  const d = new Float32Array(maxLag)
  for (let L = 1; L < maxLag; L++) { let s = 0; for (let i = a; i < a + W; i++) { const v = x[i] - x[i + L]; s += v * v } d[L] = s }
  const cm = new Float32Array(maxLag)
  let sum = 0
  for (let L = 1; L < maxLag; L++) { sum += d[L]; cm[L] = d[L] * L / (sum || 1) }
  let L = 19
  while (L < maxLag - 1 && cm[L] >= 0.15) L++
  if (L >= maxLag - 1) return null
  while (L < maxLag - 2 && cm[L + 1] < cm[L]) L++
  const lag = L + (cm[L - 1] - cm[L + 1]) / (2 * (cm[L - 1] - 2 * cm[L] + cm[L + 1]) || 1)   // parabolic peak
  return 69 + 12 * Math.log2(SR / lag / 440)
}

// leading silence off (folder samples only: presets carry their own SampleStart)
export function trimStart(x) {
  const peak = x.reduce((m, v) => Math.max(m, Math.abs(v)), 0)
  let s = 0
  while (s < x.length && Math.abs(x[s]) < peak * 0.02) s++
  return x.subarray(Math.max(0, s - 32))
}

// one zone's audio: start..end, its sustain loop repeated (forward or back-and-forth) up to MAX_S, a fade at the cut
function render(x, loop) {
  const max = MAX_S * SR
  let out
  if (loop && loop.end - loop.start > 16) {
    const a = loop.start, b = loop.end, n = b - a, xf = Math.min(Math.max(loop.xf, 64), Math.floor(n / 2))
    out = new Float32Array(max)
    out.set(x.subarray(0, Math.min(b, max)))
    let w = b, back = false
    while (w < max) {
      const start = w - (loop.pingpong ? 0 : xf)
      for (let i = 0; i < n && start + i < max; i++) {
        const v = loop.pingpong && !back ? x[b - 1 - i] : x[a + i]
        if (!loop.pingpong && i < xf) { const g = i / xf; out[start + i] = out[start + i] * Math.sqrt(1 - g) + v * Math.sqrt(g) }
        else out[start + i] = v
      }
      w = start + n
      if (loop.pingpong) back = !back
    }
  } else out = x.slice(0, max)
  const fade = Math.min(out.length === max ? FADE_S * SR : 0.005 * SR, out.length)
  for (let i = 0; i < fade; i++) out[out.length - 1 - i] *= i / fade
  return out
}

// zones: { file, root, cents, keyMin, keyMax, velMin, velMax, gain, start?, end?, loop?: {start, end, xf, pingpong},
//          trim? } (start/end/loop in the file's own frames). transpose: semitones added to every note (Ableton's
// Pitch/TransposeKey + TransposeFine/100). -> writes BASE.wav / BASE-map.txt, returns { frames, seconds }
export async function buildBank(zones, transpose, base) {
  const files = new Map(), segs = new Map(), parts = []
  let at = 0
  for (const z of zones) {
    const key = [z.file, z.start, z.end, z.loop?.start, z.loop?.end, z.loop?.pingpong].join('|')
    if (!segs.has(key)) {
      if (!files.has(z.file)) files.set(z.file, readSound(await readFile(z.file)))
      const { x, rate } = files.get(z.file), k = SR / rate
      let y = toSR(x.subarray(z.start ?? 0, z.end ? z.end + 1 : x.length), rate)
      let loop = z.loop && { start: Math.round((z.loop.start - (z.start ?? 0)) * k), end: Math.round((z.loop.end - (z.start ?? 0)) * k), xf: Math.round(z.loop.xf * k), pingpong: z.loop.pingpong }
      if (z.trim) { const t = trimStart(y); if (loop) { const d = y.length - t.length; loop = { ...loop, start: loop.start - d, end: loop.end - d } } y = t }
      if (loop && (loop.start < 0 || loop.end > y.length)) loop = null
      const audio = render(y, loop)
      segs.set(key, { start: at, length: audio.length })
      parts.push(audio)
      at += audio.length
    }
    z.seg = segs.get(key)
  }
  // loudest zone peak (with its gain) at 0.9
  let peak = 0
  for (const z of zones) { const p = parts[[...segs.values()].indexOf(z.seg)]; let m = 0; for (let i = 0; i < p.length; i++) m = Math.max(m, Math.abs(p[i])); peak = Math.max(peak, m * z.gain) }
  const norm = peak > 0 ? 0.9 / peak : 1
  const lines = []
  for (let b = 0; b < VB; b++) {
    const vel = b === VB - 1 ? 127 : b * 8 + 4   // the top bucket reaches the loudest layer (e.g. ff = 125-127)
    for (let note = 0; note < 128; note++) {
      const fits = (z) => z.keyMin <= note && note <= z.keyMax
      let cand = zones.filter((z) => fits(z) && z.velMin <= vel && vel <= z.velMax)
      if (!cand.length) cand = zones.filter((z) => z.velMin <= vel && vel <= z.velMax)   // outside every key zone: nearest
      if (!cand.length) cand = zones
      const dist = (z) => (fits(z) ? 0 : Math.min(Math.abs(note - z.keyMin), Math.abs(note - z.keyMax)))
      const z = cand.reduce((best, c) => {
        const d = dist(c) - dist(best)
        if (d) return d < 0 ? c : best
        const v = (c.velMax - c.velMin) - (best.velMax - best.velMin)
        return v < 0 || (!v && c.keyMax - c.keyMin < best.keyMax - best.keyMin) ? c : best
      })
      const speed = 2 ** ((note - z.root + transpose + z.cents / 100) / 12)
      lines.push(`${z.seg.start} ${z.seg.length} ${speed.toFixed(6)} ${(z.gain * norm).toFixed(4)};`)
    }
  }
  const all = new Float32Array(at)
  let o = 0
  for (const p of parts) { all.set(p, o); o += p.length }
  const head = Buffer.alloc(44), bytes = all.length * 4
  head.write('RIFF', 0); head.writeUInt32LE(36 + bytes, 4); head.write('WAVEfmt ', 8)
  head.writeUInt32LE(16, 16); head.writeUInt16LE(3, 20); head.writeUInt16LE(1, 22)
  head.writeUInt32LE(SR, 24); head.writeUInt32LE(SR * 4, 28); head.writeUInt16LE(4, 32); head.writeUInt16LE(32, 34)
  head.write('data', 36); head.writeUInt32LE(bytes, 40)
  await writeFile(`${base}.wav`, Buffer.concat([head, Buffer.from(all.buffer, all.byteOffset, bytes)]))
  await writeFile(`${base}-map.txt`, lines.join('\n') + '\n')
  return { frames: at, seconds: at / SR }
}
