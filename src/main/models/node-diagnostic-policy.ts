// 只允许普通列、计数和时间差；不接受子查询、任意函数、注释或多语句。
function diagnosticSelect(sql: string): boolean {
  const query = /^select (.+) from ([a-z_]\w*)(?: group by \d+(?:, ?\d+)*| order by [a-z_]\w*(?: asc| desc)? limit ([1-9]\d{0,2}))?$/i.exec(sql.trim().replace(/[ \t]+/g, ' '))
  if (!query || /^pg_|^information_schema$/i.test(query[2])) return false
  // 明细必须限行，非明细只接受含计数的统计查询。
  if (!query[3] && !/\bcount\(/i.test(query[1])) return false
  return query[1].split(',').every(column => /^(?:[a-z_]\w*|count\((?:\*|[a-z_]\w*)\)|now\(\) *- *max\([a-z_]\w*\))(?: (?:as )?[a-z_]\w*)?$/i.test(column.trim()))
}

/** 完整匹配本地 pg 诊断，返回还需在项目内核验的导入路径。 */
export function postgresDiagnostic(command: string): { config: string; driver: string } | undefined {
  const script = /^node(?:\.exe)?[ \t]+--input-type=module[ \t]+(?:-e|--eval)[ \t]+"([^"`$\\\r\n]+)"$/.exec(command)?.[1]
  if (!script) return undefined
  // 保留字符串和关键字分隔，不能把 throwError(...) 当作 throw Error(...)。
  const code = script.replace(/'[^']*'|[ \t]+/g, (token, offset: number) => {
    if (token.startsWith("'")) return token
    return /\w/.test(script[offset - 1] ?? '') && /\w/.test(script[offset + token.length] ?? '') ? ' ' : ''
  })
  const imports = /^import'(\.\/[^']+)';import ([a-zA-Z_]\w*) from'(pg|\.\/(?:[^']+\/)?node_modules\/pg\/lib\/index\.js)';const ([a-zA-Z_]\w*)=new URL\(process\.env\.DATABASE_URL\);/.exec(code)
  if (!imports) return undefined
  const [, config, pg, driver, url] = imports
  const guard = `if(!['localhost','127.0.0.1','[::1]'].includes(${url}.hostname)||process.env.NODE_ENV==='production')`
  if (!code.startsWith(guard, imports[0].length)) return undefined
  const client = /^throw (?:new )?Error\('[\p{L}\p{N} ._-]+'\);const ([a-zA-Z_]\w*)=new (\w+)\.Client\(\{connectionString:(\w+)\.href,statement_timeout:[1-9]\d{0,4}\}\);/u.exec(code.slice(imports[0].length + guard.length))
  if (!client || client[2] !== pg || client[3] !== url) return undefined
  const db = client[1]
  const bindings = [pg, url, db]
  if (new Set(bindings).size !== bindings.length || bindings.some(name => ['process', 'console', 'URL', 'Error', 'Date'].includes(name))) return undefined
  const start = `try{await ${db}.connect();await ${db}.query('BEGIN READ ONLY');`
  const end = `}catch(e){console.log(e.name,e.code)}finally{await ${db}.end()}`
  const body = code.slice(imports[0].length + guard.length + client[0].length).replace(/;$/, '')
  if (!body.startsWith(start) || !body.endsWith(end)) return undefined
  const queries = body.slice(start.length, -end.length).replace(/console\.log\(new Date\(\)\);?$/, '')
  const rows = /console\.(?:log|table)\(\(await (\w+)\.query\('([^']+)'\)\)\.rows\);/y
  if (!queries) return undefined
  while (rows.lastIndex < queries.length) {
    const match = rows.exec(queries)
    if (!match || match[1] !== db || !diagnosticSelect(match[2])) return undefined
  }
  return { config, driver }
}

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
