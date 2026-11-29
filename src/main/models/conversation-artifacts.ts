import { createHash } from 'node:crypto'
import { lstat, readdir, rm, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export function conversationArtifactRoots(dataDirectory: string) {
  const data = path.resolve(dataDirectory)
  return {
    sessions: path.join(data, 'agent-sessions'),
    workspaces: path.join(data, 'ordinary-workspaces'),
    legacy: path.join(os.tmpdir(), 'pi-runner-conversations', createHash('sha256').update(data).digest('hex'))
  }
}

const sessionDirectoryName = /^[a-f0-9]{64}$/
const roundTemporaryName = /^.+\.jsonl\.delete-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/

export function conversationArtifactKey(id: string): string {
  return createHash('sha256').update(id).digest('hex')
}

async function isDirectory(directory: string): Promise<boolean> {
  try { return (await lstat(directory)).isDirectory() }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function isManagedRoot(root: string): Promise<boolean> {
  // 包含应用数据目录或旧版临时目录的父级；lstat 不跟随链接和 Windows 联接点。
  return await isDirectory(path.dirname(root)) && await isDirectory(root)
}

export async function removeConversationArtifact(root: string, key: string): Promise<void> {
  if (!sessionDirectoryName.test(key)) throw new Error('会话存储目录名称无效')
  if (!await isManagedRoot(root)) return
  const target = path.join(root, key)
  if (await isDirectory(target)) await rm(target, { recursive: true, force: true, maxRetries: 2 })
}

export async function pruneConversationArtifacts(dataDirectory: string, ids: readonly string[]): Promise<void> {
  const retained = new Set(ids.map(conversationArtifactKey))
  const roots = conversationArtifactRoots(dataDirectory)
  for (const root of Object.values(roots)) {
    try {
      if (!await isManagedRoot(root)) continue
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !sessionDirectoryName.test(entry.name)) continue
        try {
          if (!retained.has(entry.name)) await removeConversationArtifact(root, entry.name)
          else if (root === roots.sessions) {
            // 启动时尚未有写入会话的请求，只清理已知的轮次改写临时文件。
            const directory = path.join(root, entry.name)
            for (const file of await readdir(directory, { withFileTypes: true })) {
              if (file.isFile() && roundTemporaryName.test(file.name)) await unlink(path.join(directory, file.name))
            }
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('清理会话残留失败:', error)
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('扫描会话目录失败:', error)
    }
  }
}
