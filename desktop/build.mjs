// Build the Windows x64 app without reading the user's .env, settings or paper collection.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Use 64-bit Node.js on Windows.')
const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.dirname(here)
const cache = path.join(root, '.cache', '_desktop')
const downloads = path.resolve(process.env.ARXIV_DESKTOP_DOWNLOADS || path.join(cache, 'downloads'))
const texCache = path.resolve(process.env.ARXIV_PDFTEX_DOWNLOADS || path.join(downloads, 'pdftex'))
const texInputs = process.env.ARXIV_PDFTEX_INPUTS && path.resolve(process.env.ARXIV_PDFTEX_INPUTS)
const out = path.join(root, 'release')
const env = { ...process.env, ARXIV_DESKTOP_BUILD: '1', NEXT_TELEMETRY_DISABLED: '1' }
for (const key of Object.keys(env)) {
  if (/^(DEEPSEEK_|NEXT_PUBLIC_|ARXIV_CACHE_ROOT|ARXIV_DESKTOP_SESSION|NODE_OPTIONS|NODE_PATH|MIKTEX_BIN|POPPLER_BIN|HJFY_|ARXIV_PDFTEX_|ARXIV_TEXMF)/i.test(key)) delete env[key]
}
const tools = path.join(env.SystemRoot, 'System32')
const powershell = path.join(tools, 'WindowsPowerShell/v1.0/powershell.exe')
const compiler = path.join(env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe')
const version = '1.0.4443.33'
const runtime = 'node-v24.24.0-win-x64'
const webviewHash = 'a570cb0767db31c525040c4f889aa32cedbd71ff92d5fc2e0e98b85f9530d44b'
const nodeHash = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
const sha = data => createHash('sha256').update(data).digest('hex')
const exists = file => fs.access(file).then(() => true, () => false)
const hash = async file => sha(await fs.readFile(file))

function run(exe, args, cwd, extra = {}) {
  const r = spawnSync(exe, args, { cwd, env: { ...env, ...extra }, stdio: 'inherit', windowsHide: true })
  if (r.error || r.status !== 0) throw r.error || new Error(`${path.basename(exe)} exited ${r.status}`)
}
function ps(script, vars) {
  run(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';Add-Type -AssemblyName System.IO.Compression.FileSystem;" + script], root, vars)
}
async function download(file, url, expected) {
  const target = path.join(downloads, file)
  if (!await exists(target)) {
    console.log('Downloading', file)
    const tmp = target + '.' + process.pid + '.part'
    try {
      ps('[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12;Invoke-WebRequest -UseBasicParsing -Uri $env:SOURCE_URL -OutFile $env:TARGET_FILE',
        { SOURCE_URL: url, TARGET_FILE: tmp })
      if (await hash(tmp) !== expected) throw new Error('Download integrity check failed for ' + file)
      await fs.rename(tmp, target)
    } finally { await fs.rm(tmp, { force: true }) }
  }
  if (await hash(target) !== expected) throw new Error('Verify cached dependency and retry: ' + target)
  return target
}
async function files(dir, prefix = '') {
  const list = []
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const name = prefix + entry.name
    if (entry.isDirectory()) list.push(...await files(path.join(dir, entry.name), name + '/'))
    else if (entry.isFile()) list.push(name)
    else throw new Error('Unexpected link ' + name)
  }
  return list.sort()
}

async function portable(source, app, licenses) {
  await fs.cp(path.join(source, '.next/standalone'), app, { recursive: true })
  await fs.cp(path.join(source, '.next/static'), path.join(app, '.next/static'), { recursive: true })
  const modules = new Set()
  const variants = [source, encodeURIComponent(source), encodeURIComponent(source.replaceAll('\\', '/')), source.replaceAll('\\', '/'), source.replaceAll('\\', '\\\\'), source.replaceAll('\\', '\\\\\\\\')].reverse()
  for (const name of await files(app)) {
    const file = path.join(app, name)
    if (/(^|\/)(?:\.env(?:\..*)?|\.cache|\.git|settings\.json|segments\.json|state\.json)$|\.pdf$/i.test(name)) {
      throw new Error('Unexpected data file ' + name)
    }
    if (/^node_modules\/.*\/package\.json$/.test(name)) modules.add(path.dirname(name))
    if (!/\.(?:json|js|mjs|html|map|css|txt)$/i.test(name)) continue
    const original = await fs.readFile(file, 'utf8')
    let data = original
    for (const literal of variants) data = data.replaceAll(literal, '.')
    if (data.includes(path.basename(source)) || /[A-Z]:[\\\/]+Users[\\\/]/i.test(data) && !name.startsWith('node_modules/')) {
      throw new Error('Non-portable path in ' + name)
    }
    if (data !== original) await fs.writeFile(file, data)
  }
  for (const rel of modules) {
    const dir = path.join(source, rel)
    for (const name of await fs.readdir(dir)) {
      if (!/^(?:licen[cs]e|copyright|notice)(?:\..*)?$/i.test(name)) continue
      if ((await fs.stat(path.join(dir, name))).isFile()) {
        await fs.copyFile(path.join(dir, name), path.join(licenses, rel.slice(13).replaceAll(/[\\/]/g, '_') + '-' + name))
      }
    }
  }
}

async function makePayload(work, inputs, sdk, node) {
  const source = path.join(work, 'project-' + process.pid)
  const payload = path.join(work, 'payload')
  const legal = path.join(payload, 'licenses')
  await fs.mkdir(legal, { recursive: true })
  for (const name of inputs) {
    const file = path.join(source, name)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.copyFile(path.join(root, name), file)
  }
  if (!env.npm_execpath) throw new Error('Run npm run build:desktop')
  run(process.execPath, [env.npm_execpath, 'ci', '--no-audit', '--prefer-offline', '--no-fund'], source)
  run(process.execPath, ['node_modules/next/dist/bin/next', 'build'], source)
  await portable(source, path.join(payload, 'app'), legal)
  console.log('Preparing the private pdfLaTeX tree')
  run('python', ['-I', path.join(here, 'build-pdftex.py'), texCache, path.join(payload, 'pdftex'),
    ...(texInputs ? ['--inputs', texInputs, '--offline'] : [])], root)
  run(process.execPath, [path.join(here, 'icon.mjs'), path.join(work, 'reader.ico')], source)
  ps(String.raw`
    $node=[IO.Compression.ZipFile]::OpenRead($env:NODEZIP)
    try {
      foreach ($item in @('node.exe','LICENSE')) {
        $file=if($item -eq 'node.exe'){'node.exe'}else{'licenses/node.txt'}
        [IO.Compression.ZipFileExtensions]::ExtractToFile($node.GetEntry("$env:VERSION/$item"), (Join-Path $env:PAYLOAD $file))
      }
    } finally {$node.Dispose()}
    $wv=[IO.Compression.ZipFile]::OpenRead($env:WVZIP)
    try {
      foreach ($entry in @('lib/net462/Microsoft.Web.WebView2.Core.dll','lib/net462/Microsoft.Web.WebView2.WinForms.dll','build/native/x64/WebView2Loader.dll','LICENSE.txt','NOTICE.txt')) {
        $name=[IO.Path]::GetFileName($entry)
        if ($name.EndsWith('.txt')) { $name='licenses/WebView2-'+$name }
        [IO.Compression.ZipFileExtensions]::ExtractToFile($wv.GetEntry($entry), (Join-Path $env:PAYLOAD $name))
      }
    } finally {$wv.Dispose()}
    [IO.Compression.ZipFile]::CreateFromDirectory($env:PAYLOAD, $env:ARCHIVE, [IO.Compression.CompressionLevel]::Optimal, $false)
  `, { NODEZIP: node, VERSION: runtime, WVZIP: sdk, PAYLOAD: payload, ARCHIVE: path.join(work, 'reader.zip') })
  const hashes = []
  // Recheck code, format, font and configuration files on each start.
  // The complete archive is verified before its first extraction.
  for (const name of ['node.exe', 'app/server.js', 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll',
    'WebView2Loader.dll', 'pdftex/texmf.cnf', 'pdftex/texmf-dist/web2c/texmf.cnf', 'pdftex/texmf-dist/ls-R',
    'pdftex/texmf-var/web2c/pdftex/pdflatex.fmt', 'pdftex/texmf-var/fonts/map/pdftex/updmap/pdftex.map',
    'pdftex/cjk/NotoSerifCJKsc-Regular.otf', 'pdftex/cjk/NotoSansCJKsc-Bold.otf',
    'pdftex/tlpkg/tlgs/bin/gswin64c.exe', 'pdftex/tlpkg/tlgs/bin/gsdll64.dll',
    ...(await files(path.join(payload, 'pdftex/bin/windows'), 'pdftex/bin/windows/'))]) {
    hashes.push([name, await hash(path.join(payload, name))])
  }
  const bundle = await hash(path.join(work, 'reader.zip'))
  const constants = hashes.map(([name, sum]) => `{ "${name}", "${sum}" }`).join(',\n')
  await fs.writeFile(path.join(work, 'Bundle.cs'),
    `internal static class Bundle { public const string Id = "${bundle}"; public static readonly string[,] Files = { ${constants} }; }`)
}

async function build(work) {
  const inputs = ['package.json', 'package-lock.json', 'next.config.ts', 'tsconfig.json',
    ...(await files(path.join(root, 'src'), 'src/')).filter(n => /\.(?:tsx?|css|svg|woff2?)$/i.test(n))]
  const buildFiles = ['desktop/build.mjs', 'desktop/icon.mjs', 'desktop/build-pdftex.py',
    'desktop/pdftex.lock.json', 'desktop/THIRD_PARTY.md', ...(await files(path.join(here, 'licenses'), 'desktop/licenses/'))]
  const manifest = await Promise.all([...inputs, ...buildFiles].map(async n => n + ':' + await hash(path.join(root, n))))
  const key = sha(manifest.join('\n')).slice(0, 20)
  const dest = path.join(cache, key)
  for (const dir of [downloads, out, dest]) await fs.mkdir(dir, { recursive: true })
  const sdk = await download('webview2.nupkg', `https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/${version}/microsoft.web.webview2.${version}.nupkg`, webviewHash)
  const node = await download(runtime + '.zip', `https://nodejs.org/dist/v24.24.0/${runtime}.zip`, nodeHash)
  const cached = ['reader.zip', 'Bundle.cs', 'reader.ico', 'payload/Microsoft.Web.WebView2.Core.dll', 'payload/Microsoft.Web.WebView2.WinForms.dll']
  const recorded = path.join(dest, 'complete.json')
  const sums = JSON.parse(await fs.readFile(recorded, 'utf8').catch(() => '{}'))
  const valid = await Promise.all(cached.map(async n => sums[n] && await exists(path.join(dest, n)) && await hash(path.join(dest, n)) === sums[n]))
  if (!valid.every(Boolean) || process.argv.includes('--clean')) {
    console.log('Preparing isolated Next.js bundle', key)
    await makePayload(work, inputs, sdk, node)
    await fs.mkdir(path.join(dest, 'payload'), { recursive: true })
    for (const n of cached) {
      await fs.copyFile(path.join(work, n), path.join(dest, n))
      sums[n] = await hash(path.join(dest, n))
    }
    await fs.writeFile(recorded, JSON.stringify(sums))
  }
  const exe = 'arXiv 译读.exe'
  const refs = ['System.dll', 'System.Core.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll',
    'System.IO.Compression.dll', 'System.IO.Compression.FileSystem.dll', 'System.Web.Extensions.dll',
    'payload/Microsoft.Web.WebView2.Core.dll', 'payload/Microsoft.Web.WebView2.WinForms.dll']
  run(compiler, ['/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001', '/utf8output',
    '/win32icon:reader.ico', '/win32manifest:' + path.join(here, 'app.manifest'), '/resource:reader.zip,Arxiv.Bundle',
    ...refs.map(r => '/reference:' + r), '/out:' + path.join(work, exe), 'Bundle.cs',
    ...(await fs.readdir(here)).filter(n => n.endsWith('.cs')).map(n => path.join(here, n))], dest)
  await fs.copyFile(path.join(work, exe), path.join(out, exe))
  console.log('Windows x64:', path.join(out, exe), '\nSHA-256:', await hash(path.join(out, exe)))
}

const parent = await fs.realpath(os.tmpdir())
const work = await fs.mkdtemp(path.join(parent, 'arxiv-desktop-'))
try { await build(work) }
finally {
  const target = await fs.realpath(work)
  if (target === work && path.dirname(target) === parent && path.basename(target).startsWith('arxiv-desktop-')) {
    await fs.rm(target, { recursive: true, force: true, maxRetries: 4 })
  }
}
