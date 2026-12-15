import { lstatSync, opendirSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { hiddenProjectData, within } from './security-paths'
import { literalCommand } from './windows-command-parser'

// 只匹配完整调用；不把 Electron、Python 或 subprocess 本身列为可信程序。
const preview = /^(?:\.[\\/])?(?:[a-zA-Z0-9_][\w-]*[\\/])*node_modules[\\/]\.bin[\\/]electron(?:\.cmd)?[ \t]+\.tmp[\\/](?:[\w-]+[-_])?preview[\\/](?:main|index)\.[cm]?js$/
const electron = 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'
const report = /^(?:scripts|tools)\/(?:[\w-]+\/)*(?:check|verify|validate|audit)(?:[-_][\w-]+)?\.[cm]?js --report(?: \| head -\d{1,3})?$/
const endpoint = /^(?:[a-z0-9-]+\.)+[a-z]{2,}\/[-a-zA-Z0-9_./]+$/
const pipe = /^curl -[LsS]{1,3} https:\/\/([^ ]+) \| python3 -c '([^'\n]+)'$/
const parallel = /^for u in ([a-zA-Z0-9_. /-]+); do \(curl -[LsS]{1,3} --max-time [1-9]\d? https:\/\/\$u \| python3 -c '([^'\n]+)' \$u\)& done;[ \t]*wait$/

// 导入和唯一的子进程调用由外层匹配。其余只接受文本、正则和 JSON 查询词汇。
const queryNames = new Set('sys stdin read argv re sub findall json loads print find count splitlines split join get values decode len map isinstance str dict startswith for in if else and or try except pass def return s i k v d r x a p line'.split(' '))
function queryBody(body: string): boolean {
  if (!body || /'''|"""/.test(body)) return false
  const token = /r?(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|[a-zA-Z_]\w*|[0-9 \t\n.,:;()\[\]{}=+*-]/y
  while (token.lastIndex < body.length) {
    const word = token.exec(body)?.[0]
    if (!word || (/^\w+$/.test(word) && !/^\d+$/.test(word) && !queryNames.has(word))) return false
  }
  return true
}

function stdinQuery(code: string): boolean {
  const match = /^import sys(?:,re)?;(.+)$/.exec(code)
  return !!match && queryBody(match[1])
}

function pricingQuery(command: string): boolean {
  const script = /^python3 - <<'PY'\nimport subprocess,re,json\ns=subprocess\.check_output\(\['curl','-[LsS]{1,3}','https:\/\/([^']+)'\]\)\.decode\(\);([\s\S]+)\nPY$/.exec(command)
  if (script) return endpoint.test(script[1]) && !/^PY$/m.test(script[2]) && queryBody(script[2])
  const loop = parallel.exec(command)
  if (loop) {
    const urls = loop[1].split(' ')
    return urls.length <= 16 && urls.every(url => endpoint.test(url)) && stdinQuery(loop[2])
  }
  const single = pipe.exec(command)
  return !!single && endpoint.test(single[1]) && stdinQuery(single[2])
}

const electronSetup = 'export ELECTRON_RUN_AS_NODE=1; '
const directElectron = `ELECTRON_RUN_AS_NODE=1 ${electron} `
const runtimePath = /^(?:chmod u\+x (\.tmp\/[\w-]+)\/node && |export )PATH="\$PWD\/(\.tmp\/[\w-]+)(?::(\$HOME\/[^:"\r\n]+))?:\$PATH"(;?) /
const pnpmCheck = /^pnpm (?:[a-zA-Z0-9_][\w-]*:)*(?:review|check|typecheck)$/
const pnpmTest = /^[ \t]*PATH="([^"\r\n]+):\$PATH"[ \t]+(pnpm[ \t]+test[ \t]+\S[^\r\n]*)\n*$/
const systemBin = /^(?:\/(?:usr|opt)(?:\/[\w@+-][\w.@+-]*)*)?\/bin$/
const userPnpmBin = /^\$HOME\/(?:Library\/pnpm|\.local\/share\/pnpm)(?:\/bin)?$/

// 不存在的 PATH 项会被 Shell 跳过；存在时还要检查实际目录，不能只看链接名称。
function pnpmToolDirectory(directory: string, cwd: string): boolean {
  if (userPnpmBin.test(directory)) {
    const home = process.env.HOME
    if (!home || !path.isAbsolute(home) || home.includes(':')) return false
    directory = path.join(home, directory.slice('$HOME/'.length))
  } else if (!systemBin.test(directory)) return false
  try {
    const resolved = realpathSync.native(directory)
    if (resolved !== directory && !systemBin.test(resolved)) return false
    const info = lstatSync(resolved)
    return info.isDirectory() && !(info.mode & 0o002) && !within(cwd, resolved)
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' }
}

/** 只解析单次测试的 PATH 前缀；实际调用仍须通过普通开发命令审核，快照后复核路径。 */
export function pnpmTestSetup(command: string, cwd: string, safeStep: (step: string) => boolean): (() => boolean) | undefined {
  if (process.platform === 'win32' || command.length > 16000) return undefined
  const match = pnpmTest.exec(command)
  if (!match) return undefined
  const directories = match[1].split(':')
  const words = literalCommand(match[2])
  if (directories.length > 16 || words?.length !== 3 || !safeStep(match[2])) return undefined
  const file = words[2].replace(/^\.\//, '')
  const parts = file.split('/')
  if (parts.length > 64 || !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)
    || parts.some(part => !/^\.?[\p{L}\p{N}_][\p{L}\p{N}_. -]*$/u.test(part) || hiddenProjectData(part))) return undefined
  const valid = (): boolean => {
    if (!directories.every(directory => pnpmToolDirectory(directory, cwd))) return false
    let target = cwd
    try {
      for (const [index, part] of parts.entries()) {
        target = path.join(target, part)
        const info = lstatSync(target, { throwIfNoEntry: false })
        if (!info) return true
        if (index === parts.length - 1 ? !info.isFile() : !info.isDirectory()) return false
      }
      return true
    } catch { return false }
  }
  return valid() ? valid : undefined
}

// PATH 首项只能提供 node，不能同时替换 pnpm 或后续脚本使用的其他命令。
function runtimeIdentity(cwd: string, relative: string): string | undefined {
  try {
    const runtime = path.join(cwd, relative)
    if (!lstatSync(path.join(cwd, '.tmp')).isDirectory() || !lstatSync(runtime).isDirectory()) return undefined
    const dir = opendirSync(runtime)
    try {
      if (dir.readSync()?.name !== 'node' || dir.readSync()) return undefined
    } finally { dir.closeSync() }
    const node = lstatSync(path.join(runtime, 'node'), { bigint: true })
    if (!node.isFile() || node.nlink !== 1n || (node.mode & 0o6022n) !== 0n) return undefined
    return `${node.dev}:${node.ino}:${node.ctimeNs}`
  } catch { return undefined }
}

// 两种 PATH 写法使用相同的检查。返回复核函数，在快照完成后再次检查文件身份。
export function localRuntimeSetup(command: string, cwd: string, safeStep: (step: string) => boolean): (() => boolean) | undefined {
  if (process.platform === 'win32' || command.length > 16000) return undefined
  const text = command.replace(/^[ \t]+|[ \t\n]+$/g, '')
  const match = runtimePath.exec(text)
  if (!match) return undefined
  const [prefix, chmodTarget, directory, pnpmDirectory, separator] = match
  if (chmodTarget ? chmodTarget !== directory || separator !== '' : separator !== ';') return undefined
  const steps = text.slice(prefix.length).split(' && ')
  if (!steps.every(step => pnpmCheck.test(step) && safeStep(step))) return undefined
  const validPath = (): boolean => !pnpmDirectory || pnpmToolDirectory(pnpmDirectory, cwd)
  if (!validPath()) return undefined
  const identity = runtimeIdentity(cwd, directory)
  if (identity) return () => validPath() && runtimeIdentity(cwd, directory) === identity
}

export function developmentQuery(command: string): boolean {
  if (command.length > 16000) return false
  const text = command.replace(/^[ \t]+|[ \t\n]+$/g, '')
  if (preview.test(text)) return true
  if (process.platform === 'win32' || /[\r\0]/.test(text)) return false
  if (text.startsWith(electronSetup)) {
    const [assignment, ...steps] = text.slice(electronSetup.length).split(/; | && /)
    const variable = assignment.split('=')[0]
    if (!/^(?:E|ELECTRON(?:_BIN|_EXE)?)$/.test(variable) || assignment !== `${variable}=${electron}`) return false
    const prefix = `$${variable} `
    return steps.length > 0 && steps.every(step => step.startsWith(prefix) &&
      (step === `${prefix}node_modules/typescript/bin/tsc --noEmit` || report.test(step.slice(prefix.length))))
  }
  const parts = text.split(/; (?=python3 - <<|for u in )/)
  return parts.length <= 2 && parts.every(part =>
    (part.startsWith(directElectron) && report.test(part.slice(directElectron.length))) || pricingQuery(part))
}
