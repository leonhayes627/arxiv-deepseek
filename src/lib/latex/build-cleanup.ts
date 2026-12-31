import fs from 'node:fs/promises'
import path from 'node:path'

const image = /\.(?:png|jpe?g|pdf|eps|ps|mps|tiff?|svg|webp)$/i
const block = 256 * 1024

async function identity(file: string) {
  const info = await fs.lstat(file, { bigint: true })
  if (!info.isFile()) throw new Error('Not a regular file')
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/')
}

/** Compare in bounded blocks. Content, file identity and the resolved
 * destination must all agree before retiring a generated duplicate. */
async function removeTwin(original: string, copy: string, buffers: [Buffer, Buffer]) {
  if (await fs.realpath(copy) !== copy || await fs.realpath(original) !== original) return 0
  const [left, right] = await Promise.all([identity(original), identity(copy)])
  const a = await fs.open(original, 'r')
  let size = 0
  try {
    const b = await fs.open(copy, 'r')
    try {
      size = (await a.stat()).size
      if (!size || (await b.stat()).size !== size) return 0
      for (let offset = 0; offset < size; offset += block) {
        const length = Math.min(block, size - offset)
        const [x, y] = await Promise.all([a.read(buffers[0], 0, length, offset), b.read(buffers[1], 0, length, offset)])
        if (x.bytesRead !== length || y.bytesRead !== length ||
            !buffers[0].subarray(0, length).equals(buffers[1].subarray(0, length))) return 0
      }
    } finally { await b.close() }
  } finally { await a.close() }
  if (await identity(original) !== left || await identity(copy) !== right || await fs.realpath(copy) !== copy) return 0
  await fs.unlink(copy)
  return size
}

// Only the newly generated build of this paper, after a durable PDF commit.
// Keep the assembled TeX, references (.aux), diagnostics, converted graphics
// without a matching original, and anything missing, edited or still in use.
export async function cleanBuildCopies(srcDir: string, buildDir: string, files: string[], rendered: string) {
  const parent = path.dirname(buildDir)
  if (!path.isAbsolute(buildDir) || buildDir !== path.resolve(buildDir) ||
      path.basename(buildDir) !== 'build' || path.dirname(srcDir) !== parent ||
      !['src', '.pdf-wrapper'].includes(path.basename(srcDir)) ||
      !rendered.startsWith(buildDir + path.sep) || path.resolve(rendered) !== rendered ||
      !rendered.toLowerCase().endsWith('.pdf')) return 0
  const final = path.join(parent, 'paper.pdf')
  const memory: [Buffer, Buffer] = [Buffer.allocUnsafe(block), Buffer.allocUnsafe(block)]
  let bytes = await removeTwin(final, rendered, memory).catch(() => 0)
  if (!bytes) return 0
  for (const file of files) {
    if (!image.test(file) || path.isAbsolute(file) || file.split(/[\\/]/).some(p => !p || p === '..' || p === '.')) continue
    const copy = path.resolve(buildDir, file)
    if (copy === rendered || !copy.startsWith(buildDir + path.sep)) continue
    const asset = path.resolve(srcDir, file)
    if (asset.startsWith(srcDir + path.sep)) bytes += await removeTwin(asset, copy, memory).catch(() => 0)
  }
  return bytes
}
