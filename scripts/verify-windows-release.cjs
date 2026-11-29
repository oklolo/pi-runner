const fs = require('node:fs/promises')
const { createReadStream } = require('node:fs')
const { createHash } = require('node:crypto')
const path = require('node:path')

async function verifyArtifact(directory, name, metadata, algorithm, encoding) {
  const file = path.join(directory, name)
  const { size } = await fs.stat(file)
  if (metadata?.size !== size) throw new Error(`${name}：文件大小与发行元数据不符`)
  const hash = createHash(algorithm)
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  const expected = metadata[algorithm]
  const actual = hash.digest(encoding)
  if (typeof expected !== 'string' || actual !== (encoding === 'hex' ? expected.toLowerCase() : expected)) {
    throw new Error(`${name}：${algorithm} 与发行元数据不符`)
  }
}

async function main() {
  const directory = path.resolve(__dirname, '../release')
  const metadata = JSON.parse(await fs.readFile(path.join(directory, 'latest.yml'), 'utf8'))
  const installer = 'pi-runner-setup.exe'
  const portable = 'pi-runner-portable.zip'
  const setup = metadata.files?.find(file => file.url === installer)
  if (metadata.path !== installer || !setup || setup.sha512 !== metadata.sha512 || metadata.portable?.name !== portable) {
    throw new Error('latest.yml：安装包或便携包的元数据不一致')
  }
  await verifyArtifact(directory, installer, setup, 'sha512', 'base64')
  await verifyArtifact(directory, portable, metadata.portable, 'sha256', 'hex')
  console.log('发行包大小与哈希校验通过')
}

main().catch(error => {
  console.error(`发行包校验失败：${error.message}`)
  process.exitCode = 1
})
