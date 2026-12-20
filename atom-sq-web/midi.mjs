// MIDI file -> the autoplay's qlist: "DELAY sq-auto NOTE VEL HAND;" (DELAY in ms since the line before, VEL 0 = off,
// HAND 0 = right, 1 = left). No dependencies. Drums (channel 10) are left out.
// Hands: each track/channel with notes is a part; with two or more parts the higher-sounding ones are the right hand,
// with one part the notes split at middle C (60 and up = right).

function parse(buf) {
  if (buf.toString('latin1', 0, 4) !== 'MThd') throw new Error('not a MIDI file')
  const ntracks = buf.readUInt16BE(10), division = buf.readUInt16BE(12)
  if (division & 0x8000) throw new Error('SMPTE timing is not supported')
  const events = [], tempos = []
  let at = 8 + buf.readUInt32BE(4)
  for (let tr = 0; tr < ntracks && at < buf.length; tr++) {
    const end = Math.min(buf.length, at + 8 + buf.readUInt32BE(at + 4))
    let i = at + 8, tick = 0, status = 0
    const vlq = () => { let v = 0, b, n = 0; do { if (++n > 4 || i >= end) throw new Error('bad length'); b = buf[i++]; v = (v << 7) | (b & 0x7f) } while (b & 0x80); return v }
    while (i < end) {
      tick += vlq()
      if (buf[i] & 0x80) status = buf[i++]
      if (status === 0xff) {
        const type = buf[i++], len = vlq()
        if (type === 0x51) tempos.push([tick, buf.readUIntBE(i, 3)])
        i += len
      } else if (status === 0xf0 || status === 0xf7) i += vlq()
      else {
        const kind = status & 0xf0, ch = status & 0x0f, a = buf[i++], b = kind === 0xc0 || kind === 0xd0 ? 0 : buf[i++]
        if (ch === 9) continue
        if (kind === 0x90 && b > 0) events.push({ tick, on: true, p: a, v: b, part: `${tr}-${ch}` })
        else if (kind === 0x80 || kind === 0x90) events.push({ tick, on: false, p: a, v: 0, part: `${tr}-${ch}` })
      }
    }
    at = end
  }
  // ticks -> ms through the tempo changes (500000 us per quarter until the first one)
  tempos.sort((x, y) => x[0] - y[0])
  const ms = (t) => {
    let out = 0, last = 0, us = 500000
    for (const [tt, u] of tempos) { if (tt >= t) break; out += (tt - last) * us / division / 1000; last = tt; us = u }
    return out + (t - last) * us / division / 1000
  }
  for (const e of events) e.ms = Math.round(ms(e.tick))
  return events
}

export function midiToQlist(buf) {
  const events = parse(buf)
  // hands
  const sum = {}
  for (const e of events) if (e.on) (sum[e.part] ??= []).push(e.p)
  const parts = Object.keys(sum)
  const avg = Object.fromEntries(parts.map((k) => [k, sum[k].reduce((a, b) => a + b, 0) / sum[k].length]))
  const sorted = Object.values(avg).sort((a, b) => a - b), mid = (sorted[0] + sorted[sorted.length - 1]) / 2
  const handOf = (e) => parts.length < 2 || sorted[0] === sorted[sorted.length - 1] ? (e.p >= 60 ? 0 : 1) : (avg[e.part] >= mid ? 0 : 1)
  // note-offs keep the hand of their note-on
  const held = {}
  for (const e of events.sort((x, y) => x.ms - y.ms || x.on - y.on)) {
    if (e.on) { e.h = handOf(e); (held[e.p] ??= []).push(e.h) }
    else e.h = held[e.p]?.shift() ?? (e.p >= 60 ? 0 : 1)
  }
  let last = 0
  return events.map((e) => { const d = e.ms - last; last = e.ms; return `${d} sq-auto ${e.p} ${e.v} ${e.h};` }).join('\n') + '\n'
}
