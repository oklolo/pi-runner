import { lstatSync, opendirSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { parseDocument } from 'yaml'
import { hiddenProjectData, validateToolPathSyntax, within } from './security-paths'
import { postgresDiagnostic } from './node-diagnostic-policy'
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

// 只接受普通项目相对路径；父目录跳转由工作区规则单独处理。
function projectParts(file: string): string[] | undefined {
  const parts = file.replace(/^\.\//, '').split('/')
  if (parts.length > 64 || parts.some(part => !/^\.?[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u.test(part)
    || part.endsWith('.') || hiddenProjectData(part))) return undefined
  try { validateToolPathSyntax(file) } catch { return undefined }
  return parts
}

function sourceParts(file: string): string[] | undefined {
  return /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file) ? projectParts(file) : undefined
}

// 只接受输出文件名的 Git 查询，通配符须加引号，不能由外层 Shell 展开。
function gitSourceList(query: string): boolean {
  const match = /^git[ \t]+(?:diff[ \t]+--name-only(?:[ \t]+HEAD)?|ls-files[ \t]+--others[ \t]+--exclude-standard)[ \t]+--[ \t]+(.+)$/.exec(query.trim())
  return !!match && match[1].split(/[ \t]+/).every(pattern => /^(['"])\*\.(?:[cm]?[jt]s|[jt]sx)\1$/.test(pattern))
}

/** 完整匹配 Git 文件列表传给 ESLint 的调用；不把一般命令替换或 PowerShell splatting 当作字面量。 */
export function gitFileLint(command: string, cwd: string): { review: string; execute: string; revalidate: () => boolean } | undefined {
  if (command.length > 16000 || /[\r\n\0`]/.test(command)) return undefined
  const windows = process.platform === 'win32'
  const match = /^(?:\$([a-zA-Z_]\w*)[ \t]*=[ \t]*([^;]+);[ \t]*)?(pnpm(?:\.cmd)?[ \t]+exec[ \t]+eslint)[ \t]+(.+)$/.exec(command.trim())
  if (!match) return undefined
  const [, variable, query, invocation, args] = match
  const separated = args.startsWith('-- ') || args.startsWith('--\t')
  let remaining = separated ? args.slice(2).trimStart() : args
  if (variable) {
    if (!windows || !gitSourceList(query) || remaining.split(/[ \t]/, 1)[0] !== `@${variable}`) return undefined
    remaining = remaining.slice(variable.length + 1).trimStart()
  } else {
    let count = 0
    while (remaining.startsWith('$(') || windows && remaining.startsWith('(')) {
      const group = /^\$?\(([^()]+)\)(?:[ \t]+|$)/.exec(remaining)
      if (!group || ++count > 16 || !gitSourceList(group[1])) return undefined
      remaining = remaining.slice(group[0].length)
    }
    if (!count) return undefined
  }
  const files = remaining ? remaining.split(/[ \t]+/).map(sourceParts) : []
  const revalidate = (): boolean => files.every(parts => !!parts && ordinaryProjectPath(cwd, parts))
  if (files.length > 128 || !revalidate()) return undefined
  // 即使仓库中有以 - 开头的文件，也不能让它成为 ESLint 的配置或输出选项。
  return {
    // 只在已绑定的变量处去掉响应文件歧义，保留其余内容交给通用审核。
    review: variable ? command.replace(`@${variable}`, '') : command,
    execute: separated ? command : command.replace(invocation, `${invocation} --`),
    revalidate
  }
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

function ordinaryProjectPath(cwd: string, parts: string[], directory = false): boolean {
  let target = cwd
  try {
    for (const [index, part] of parts.entries()) {
      target = path.join(target, part)
      const info = lstatSync(target, { throwIfNoEntry: false })
      if (!info) return true
      if (!directory && index === parts.length - 1 ? !info.isFile() : !info.isDirectory()) return false
    }
    return true
  } catch { return false }
}

// 只展开工作区声明的普通目录和单层 *，不执行 pnpm、钩子或配置脚本。
function workspacePackage(cwd: string, selector: string): string | undefined {
  let budget = 4 * 1024 * 1024
  const read = (file: string): string | undefined => {
    const info = lstatSync(file, { throwIfNoEntry: false })
    if (!info) return undefined
    if (!info.isFile() || info.size > 256 * 1024 || (budget -= info.size) < 0) throw new Error('工作区清单无法安全读取')
    return readFileSync(file, 'utf8')
  }
  const config = parseDocument(read(path.join(cwd, 'pnpm-workspace.yaml')) ?? '')
  if (config.errors.length || config.warnings.length) return undefined
  const patterns: unknown = config.toJS({ maxAliasCount: 0 })?.packages
  if (!Array.isArray(patterns) || !patterns.length || patterns.length > 64) return undefined
  const candidates = new Set([cwd])
  let remaining = 1024
  for (const pattern of patterns) {
    if (typeof pattern !== 'string') return undefined
    const parts = pattern.replace(/^\.\//, '').replace(/\/$/, '').split('/')
    if (parts.length > 10) return undefined
    let dirs = [cwd]
    for (const part of parts) {
      if (part !== '*' && (!/^@?\w[\w.-]*$/.test(part) || part.endsWith('.'))) return undefined
      const next: string[] = []
      for (const dir of dirs) {
        if (--remaining < 0) return undefined
        if (part !== '*') {
          const target = path.join(dir, part)
          const info = lstatSync(target, { throwIfNoEntry: false })
          if (!info) continue
          if (!info.isDirectory()) return undefined
          next.push(target)
          continue
        }
        const handle = opendirSync(dir)
        try {
          for (let entry; (entry = handle.readSync());) {
            if (--remaining < 0 || entry.isSymbolicLink()) return undefined
            if (entry.isDirectory() && !hiddenProjectData(entry.name) && entry.name !== 'node_modules') next.push(path.join(dir, entry.name))
          }
        } finally { handle.closeSync() }
      }
      dirs = next
    }
    for (const dir of dirs) candidates.add(dir)
  }
  let selected: string | undefined
  for (const dir of candidates) {
    const manifest = read(path.join(dir, 'package.json'))
    if (manifest === undefined || JSON.parse(manifest).name !== selector) continue
    if (selected) return undefined
    selected = dir
  }
  return selected
}

// 只允许给单次 Vite 构建设置环境，不放行通用 PowerShell 赋值或部署脚本。
const viteEnvironment = /^\$env:DEPLOY_ENV[ \t]*=[ \t]*'[a-zA-Z][\w-]*'[ \t]*;[ \t]*/i

export function pnpmWorkspaceScript(command: string, cwd: string): (() => boolean) | false | undefined {
  const text = command.trim()
  const environment = process.platform === 'win32' && viteEnvironment.exec(text)
  const invocation = environment ? text.slice(environment[0].length) : text
  const match = /^pnpm(?:\.cmd)?[ \t]+(?:--filter=|(?:--filter|-F)[ \t]+)((?:@[\w-][\w.-]*\/)?[\w][\w.-]*)[ \t]+exec[ \t]+(.+)$/.exec(invocation)
  if (!match) return undefined
  const [, selector, child] = match
  const target = /^(node[ \t]+|tsx[ \t]+(?:--test[ \t]+|--import[ \t]+(\.\/\S+)[ \t]+)?|vite[ \t]+build[ \t]+--outDir(?:=|[ \t]+))((?:\.\.\/)+)(\S+)$/.exec(child)
  if (!target) return undefined
  const [, tool, module, prefix, file] = target
  const build = tool.startsWith('vite')
  if (selector.includes('...') || environment && !build) return false
  if (tool.startsWith('node') && !/\.[cm]?js$/i.test(file)) return false
  const preload = module && sourceParts(module)
  const parts = build ? projectParts(file) : sourceParts(file)
  if (!parts || module && !preload || build && parts.length < 2) return false
  const resolve = (): string | undefined => {
    try {
      const dir = workspacePackage(cwd, selector)
      if (!dir || preload && !ordinaryProjectPath(dir, preload)) return undefined
      const base = path.resolve(dir, prefix)
      if (!within(cwd, base) || !ordinaryProjectPath(base, parts, build)) return undefined
      if (build) {
        // 不让构建输出覆盖包根目录、包内源码或其祖先目录。
        const output = path.join(base, ...parts)
        if (within(dir, output) || within(output, dir)) return undefined
      }
      return dir
    } catch { return undefined }
  }
  const selected = resolve()
  return selected ? () => resolve() === selected : false
}

// 固定版本的注册表依赖，禁止生命周期脚本、保存依赖及其他 npm 配置覆盖。
function localInstall(command: string, cwd: string): (() => boolean) | undefined {
  const match = /^npm(?:\.cmd)?[ \t]+install[ \t]+--prefix(?:=|[ \t]+)(\S+)[ \t]+(.+)$/.exec(command)
  if (!match) return undefined
  const parts = projectParts(match[1])
  const flags = match[2].split(/[ \t]+/)
  const dependency = flags.pop()!
  if (!parts || parts.length < 2 || !/^(?:@[\w-][\w.-]*\/)?[\w][\w.-]*@\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(dependency)) return undefined
  if (!flags.includes('--ignore-scripts') || !flags.includes('--no-save') || flags.some(flag =>
    !['--ignore-scripts', '--no-save', '--no-package-lock', '--no-audit', '--no-fund'].includes(flag))) return undefined
  return () => ordinaryProjectPath(cwd, [...parts, 'node_modules'], true)
}

function localDatabase(command: string, cwd: string): (() => boolean) | undefined {
  const init = /^initdb(?:\.exe)?[ \t]+-D[ \t]+(\S+)[ \t]+--no-locale[ \t]+-E[ \t]+UTF8[ \t]+-U[ \t]+[a-zA-Z_]\w*[ \t]+-A[ \t]+scram-sha-256[ \t]+--pwfile=(\S+)(?:[ \t]+-N)?$/.exec(command)
  if (init) {
    const data = projectParts(init[1]), password = projectParts(init[2])
    if (!data || !password || data.length < 2 || data.slice(0, -1).join('/') !== password.slice(0, -1).join('/')) return undefined
    return () => ordinaryProjectPath(cwd, data, true) && ordinaryProjectPath(cwd, password)
  }
  const diagnostic = postgresDiagnostic(command)
  if (!diagnostic) return undefined
  const config = sourceParts(diagnostic.config)
  if (!config) return undefined
  if (diagnostic.driver === 'pg') return () => ordinaryProjectPath(cwd, config)
  const driver = sourceParts(diagnostic.driver)
  if (!driver) return undefined
  return () => {
    if (!ordinaryProjectPath(cwd, config)) return false
    if (ordinaryProjectPath(cwd, driver)) return true
    // pnpm 可将 pg 链接到项目内的依赖存储。
    try {
      const resolved = realpathSync.native(path.join(cwd, ...driver))
      const parts = path.relative(cwd, resolved).split(path.sep)
      return within(cwd, resolved) && parts.includes('node_modules') && !parts.some(hiddenProjectData) && lstatSync(resolved).isFile()
    } catch { return false }
  }
}

/** undefined 表示不适用，false 表示目标校验失败，不能再按普通临时目录放行。 */
export function projectDevelopmentCommand(command: string, cwd: string): (() => boolean) | false | undefined {
  if (command.length > 16000 || /[\r\n\0]/.test(command)) return undefined
  const text = command.trim()
  const check = localInstall(text, cwd) ?? localDatabase(text, cwd)
  if (check) return check() ? check : false
  return pnpmWorkspaceScript(text, cwd)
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
  const valid = (): boolean => directories.every(directory => pnpmToolDirectory(directory, cwd)) && ordinaryProjectPath(cwd, parts)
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
