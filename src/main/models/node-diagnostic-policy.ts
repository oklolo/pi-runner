// 只允许无头启动、输出版本并关闭同一实例，不接受额外启动参数或页面操作。
const browserVersion = /^const\{(chromium|firefox|webkit)\}=require\('(?:@playwright\/test|playwright(?:-core)?)'\);\(async\(\)=>\{const([a-zA-Z_]\w*)=await\1\.launch\(\{(?:channel:'[a-z][\w-]*',headless:true|headless:true(?:,channel:'[a-z][\w-]*')?),?\}\);console\.log\(\2\.version\(\)\);await\2\.close\(\);?\}\)\(\);?$/

/** 仅识别固定的包定位/加载诊断，不求值代码。加载项目依赖仍按开发操作保存快照。 */
export function nodePackageDiagnostic(args: string[]): boolean {
  if (args.length !== 2 || !['-e', '--eval'].includes(args[0])) return false
  const code = args[1]
  // 字符串只允许静态包名，不能携带路径、转义、空白或额外代码。
  const strings = code.match(/(['"])[^'"]*\1/g) ?? []
  if (!strings.length || strings.some(value => !/^(['"])(?:@[\w.-]+\/)?[a-zA-Z0-9_][\w.-]*\1$/.test(value))) return false
  const normalized = code.replace(/\s+/g, '').replace(/"/g, "'")
  if (browserVersion.test(normalized)) return true
  const module = normalized.match(/require(?:\.resolve)?\('((?:@[\w.-]+\/)?[a-zA-Z0-9_][\w.-]*)'\)/)?.[1]
  if (!module) return false
  const resolve = `console.log(require.resolve('${module}'))`
  const load = `console.log(require('${module}'))`
  return [resolve, `${resolve};`, load, `${load};`,
    `${resolve};try{${load}}catch(e){console.error(e.message);process.exitCode=1}`,
    `${resolve};try{${load};}catch(e){console.error(e.message);process.exitCode=1}`,
  ].includes(normalized.replace(/;$/, ''))
}
