// 生成应用图标（纯 Node，无依赖）：蓝底圆角方块 + 白色声波条
// 用法：node scripts/gen-icons.mjs
import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(root, 'src-tauri', 'icons')
mkdirSync(outDir, { recursive: true })

function crc32(buf) {
  let c, table = crc32.table
  if (!table) {
    table = crc32.table = new Int32Array(256)
    for (let n = 0; n < 256; n++) {
      c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      table[n] = c
    }
  }
  c = -1
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ table[(c ^ buf[i]) & 0xff]
  return (c ^ -1) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}

function encodePNG(size, pixels /* RGBA */) {
  const raw = Buffer.alloc((size * 4 + 1) * size)
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0
    pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// 以 4x 超采样绘制，再下采样抗锯齿
function render(size) {
  const ss = 4
  const S = size * ss
  const rgba = Buffer.alloc(size * size * 4)
  const radius = S * 0.22
  const bars = [0.32, 0.58, 0.9, 0.58, 0.32] // 声波高度比例
  const barW = S * 0.085
  const gap = S * 0.07
  const totalW = bars.length * barW + (bars.length - 1) * gap
  const x0 = (S - totalW) / 2
  const cy = S / 2
  const roundRect = (cx, cy, w, h, r) => {
    const dx = Math.max(Math.abs(cx - S / 2) - (w / 2 - r), 0)
    const dy = Math.max(Math.abs(cy - S / 2) - (h / 2 - r), 0)
    return dx * dx + dy * dy <= r * r
  }
  const insideBar = (px, py) => {
    for (let i = 0; i < bars.length; i++) {
      const bx = x0 + i * (barW + gap)
      const bh = S * bars[i]
      if (px >= bx && px <= bx + barW && py >= cy - bh / 2 && py <= cy + bh / 2) {
        const r = barW / 2
        return roundRect(bx + barW / 2, cy, barW, bh, r) || true
      }
    }
    return false
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let bg = 0, fg = 0
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const px = x * ss + sx + 0.5, py = y * ss + sy + 0.5
          if (roundRect(px, py, S * 0.94, S * 0.94, radius)) {
            bg++
            if (insideBar(px, py)) fg++
          }
        }
      }
      const n = ss * ss
      const a = bg / n
      // 前景白 (255,255,255)，背景 #2563EB
      const r = (255 * fg + 0x25 * (bg - fg)) / n
      const g = (255 * fg + 0x63 * (bg - fg)) / n
      const b = (255 * fg + 0xeb * (bg - fg)) / n
      const o = (y * size + x) * 4
      rgba[o] = Math.round(r / Math.max(a, 1e-6))
      rgba[o + 1] = Math.round(g / Math.max(a, 1e-6))
      rgba[o + 2] = Math.round(b / Math.max(a, 1e-6))
      rgba[o + 3] = Math.round(a * 255)
    }
  }
  return rgba
}

function makeIco(pngs /* [{size, buf}] */) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(pngs.length, 4)
  const entries = []
  let offset = 6 + pngs.length * 16
  for (const { size, buf } of pngs) {
    const e = Buffer.alloc(16)
    e[0] = size >= 256 ? 0 : size
    e[1] = size >= 256 ? 0 : size
    e.writeUInt16LE(1, 4)
    e.writeUInt16LE(32, 6)
    e.writeUInt32LE(buf.length, 8)
    e.writeUInt32LE(offset, 12)
    offset += buf.length
    entries.push(e)
  }
  return Buffer.concat([header, ...entries, ...pngs.map((p) => p.buf)])
}

const sizes = [16, 32, 128, 256]
const pngs = sizes.map((size) => ({ size, buf: encodePNG(size, render(size)) }))
writeFileSync(join(outDir, '16x16.png'), pngs[0].buf)
writeFileSync(join(outDir, '32x32.png'), pngs[1].buf)
writeFileSync(join(outDir, '128x128.png'), pngs[2].buf)
writeFileSync(join(outDir, '128x128@2x.png'), pngs[3].buf)
writeFileSync(join(outDir, 'icon.png'), pngs[3].buf)
writeFileSync(join(outDir, 'icon.ico'), makeIco(pngs))
writeFileSync(join(root, 'public', 'icon.png'), pngs[3].buf)
console.log('icons written to', outDir)
