import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

const home = 'http://127.0.0.1:3000'
async function ready() {
  try {
    const r = await fetch(home + '/api/settings', { signal: AbortSignal.timeout(1500) })
    if (r.ok && (await r.json()).provider === 'deepseek') return true
    throw new Error('3000 端口已被其他服务占用。')
  } catch (error) {
    if (error.cause?.code === 'ECONNREFUSED') return false
    throw error
  }
}

if (!await ready()) {
  const server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', '3000'],
    { stdio: 'inherit', windowsHide: true })
  server.on('exit', code => { process.exitCode = code ?? 0 })
  while (server.exitCode === null && !await ready()) await delay(300)
  if (server.exitCode !== null) process.exit(server.exitCode)
  console.log('关闭此窗口即可停止服务。')
}
console.log('论文翻译已启动', home)
spawn('explorer.exe', [home], { windowsHide: true, stdio: 'ignore' }).on('error', () => {
  console.log('请在浏览器中打开', home)
})
