// Render in a short-lived process so native libraries are unlocked before Windows cleanup.
import fs from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
const root = process.cwd()

async function icon(sharp, output) {
  const svg = await fs.readFile(path.join(root, 'src/app/icon.svg'))
  const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256]
  const header = Buffer.alloc(6 + 16 * sizes.length)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(sizes.length, 4)
  const parts = [header]
  let offset = header.length
  for (const [i, size] of sizes.entries()) {
    const png = await sharp(svg, { density: 1152 }).resize(size).png().toBuffer()
    const pos = 6 + i * 16
    header[pos] = header[pos + 1] = size % 256
    header.writeUInt16LE(1, pos + 4)
    header.writeUInt16LE(32, pos + 6)
    header.writeUInt32LE(png.length, pos + 8)
    header.writeUInt32LE(offset, pos + 12)
    offset += png.length
    parts.push(png)
  }
  await fs.writeFile(output, Buffer.concat(parts))
}

await icon(createRequire(path.join(root, 'package.json'))('sharp'), process.argv[2])
