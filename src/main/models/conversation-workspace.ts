import { cp, lstat, mkdir, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { conversationArtifactKey, conversationArtifactRoots, removeConversationArtifact } from './conversation-artifacts'
import { profileId } from './model-validation'

/** Per-conversation workspaces live beside app data, separate from durable history. */
export class ConversationWorkspace {
  private readonly root: string
  private readonly legacyRoot: string

  constructor(dataDirectory: string) {
    const roots = conversationArtifactRoots(dataDirectory)
    this.root = roots.workspaces
    this.legacyRoot = roots.legacy
  }

  private directory(id: string): string {
    return path.join(this.root, conversationArtifactKey(profileId(id)))
  }

  async ensure(id: string): Promise<string> {
    const target = this.directory(id)
    await mkdir(this.root, { recursive: true })
    try {
      await lstat(target)
      return target
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const legacy = path.join(this.legacyRoot, path.basename(target))
    try {
      await rename(legacy, target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EXDEV') {
        try { await cp(legacy, target, { recursive: true, errorOnExist: true, force: false }) }
        catch (copyError) {
          await rm(target, { recursive: true, force: true })
          throw copyError
        }
        await rm(legacy, { recursive: true, force: true })
      } else if ((error as NodeJS.ErrnoException).code === 'EEXIST' || (error as NodeJS.ErrnoException).code === 'ENOTEMPTY') {
        return target
      } else if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        await mkdir(target, { recursive: true })
      } else throw error
    }
    return target
  }

  async remove(id: string): Promise<void> {
    const key = conversationArtifactKey(profileId(id))
    const results = await Promise.allSettled([this.root, this.legacyRoot].map(root => removeConversationArtifact(root, key)))
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }
}
