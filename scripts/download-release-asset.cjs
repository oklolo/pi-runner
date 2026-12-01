const { randomUUID, createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')

async function downloadReleaseAsset(downloader, url, destination, checksum, agent) {
  const requestUrl = new URL(url)
  for (let attempt = 1; ; attempt++) {
    try {
      await downloader.download(requestUrl.href, destination, {
        quiet: true, timeout: { request: 300_000 }, retry: { limit: 0 }, agent,
      })
      break
    } catch (error) {
      const status = error.response?.statusCode ?? error.statusCode
      if (status !== 618 || attempt >= 3 || requestUrl.hostname !== 'github.com') {
        throw new Error(`下载 ${path.basename(new URL(url).pathname)} 失败：${error.message}`, { cause: error })
      }
      // 从原始 Release 地址重新获取签名链接，避免命中已过期的重定向缓存。
      requestUrl.searchParams.set('cacheBust', randomUUID())
      console.warn(`GitHub 下载链接已过期（HTTP 618），正在重新获取：${path.basename(requestUrl.pathname)}……`)
    }
  }
  if (createHash('sha256').update(await fs.readFile(destination)).digest('hex') !== checksum) {
    throw new Error(`下载文件 SHA-256 校验失败：${path.basename(destination)}`)
  }
}

module.exports = { downloadReleaseAsset }
