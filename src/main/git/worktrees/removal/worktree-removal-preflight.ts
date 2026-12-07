import { join } from 'node:path'
import { resolveWorktreeHostPath } from '../../../../shared/git/metadata/git-metadata-path'
import { isWorktreePathMissing } from '../../../workspaces/removal/worktree-removal-safety'
import {
  SUBMODULE_DIRTY_REMOVAL_DETAIL,
  SUBMODULE_REMOVAL_REFUSAL
} from '../../../../shared/worktree/removal/removal'
import { gitOptionalLocksDisabledEnv } from '../../command-runner/git-environment/git-process-env'
import { gitStreamStdout, type GitStreamOptions } from '../../command-runner/git-stream-stdout'
import { resolveGitDir } from '../../source-control/resolve-git-dir'
import type { WorktreeRemovalPreflightOptions } from '../worktree-operation-options'
import {
  WORKTREE_REMOVAL_PREFLIGHT_TIMEOUT_MS,
  gitExecOptions
} from '../worktree-operation-options'

export async function assertWorktreeCleanForRemoval(
  worktreePath: string,
  force = false,
  options: WorktreeRemovalPreflightOptions = {},
  adminDirectory?: string
): Promise<void> {
  if (force) {
    return
  }

  const { ignoredUntrackedPaths = [], ...gitOptions } = options
  const env = gitOptionalLocksDisabledEnv()
  if (adminDirectory) {
    env.GIT_DIR = join(worktreePath, '.git')
    env.GIT_WORK_TREE = worktreePath
  }
  const execution = {
    ...gitExecOptions(worktreePath, gitOptions),
    env,
    timeoutMs: gitOptions.timeout ?? WORKTREE_REMOVAL_PREFLIGHT_TIMEOUT_MS,
    maxStderrBuffer: 64 * 1024
  }
  // Native Windows deletion bypasses Git, so Git's refusal must hold here, before any status read.
  if (
    adminDirectory &&
    (await containsSubmoduleCheckout(worktreePath, execution, adminDirectory))
  ) {
    throw new Error(SUBMODULE_DIRTY_REMOVAL_DETAIL)
  }
  // Windows refused above; elsewhere Git re-checks on delete, so a failed probe leaves the decision to Git.
  const hasSubmoduleCheckout = async (): Promise<boolean> =>
    !adminDirectory &&
    containsSubmoduleCheckout(
      resolveWorktreeHostPath(worktreePath, gitOptions) ?? worktreePath,
      execution,
      await resolveGitDir(worktreePath, gitOptions)
    ).catch(() => false)
  if (!(await hasBlockingWorktreeChanges(execution, ignoredUntrackedPaths))) {
    // Git refuses these even when clean; refuse before teardown instead of after terminals stop.
    if (await hasSubmoduleCheckout()) {
      throw new Error(SUBMODULE_REMOVAL_REFUSAL)
    }
    return
  }

  if (await hasSubmoduleCheckout()) {
    throw new Error(SUBMODULE_DIRTY_REMOVAL_DETAIL)
  }

  throw new Error('Worktree has uncommitted or untracked changes.')
}

/** Git's own refusal test: submodule repositories under the admin directory, or a gitlink checked out with its `.git`. */
async function containsSubmoduleCheckout(
  hostWorktreePath: string,
  execution: Omit<GitStreamOptions, 'onStdout'>,
  adminDirectory: string | null
): Promise<boolean> {
  if (adminDirectory && !(await isWorktreePathMissing(join(adminDirectory, 'modules')))) {
    return true
  }
  for (const gitlink of await readGitlinkPaths(execution)) {
    if (!(await isWorktreePathMissing(join(hostWorktreePath, gitlink, '.git')))) {
      return true
    }
  }
  return false
}

/** Stream the index keeping only gitlinks; a large repository's full listing exceeds the buffered cap. */
async function readGitlinkPaths(execution: Omit<GitStreamOptions, 'onStdout'>): Promise<string[]> {
  const gitlinks: string[] = []
  const keepGitlink = (entry: string): void => {
    if (entry.startsWith('160000 ')) {
      gitlinks.push(entry.slice(entry.indexOf('\t') + 1))
    }
  }
  let carry = ''
  await gitStreamStdout(['ls-files', '--stage', '-z'], {
    ...execution,
    // Only gitlink paths are retained, so index size is not a memory risk.
    maxBuffer: Number.MAX_SAFE_INTEGER,
    onStdout: (chunk) => {
      const entries = (carry + chunk).split('\0')
      carry = entries.pop() ?? ''
      entries.forEach(keepGitlink)
    }
  })
  keepGitlink(carry)
  return gitlinks
}

async function hasBlockingWorktreeChanges(
  execution: Omit<GitStreamOptions, 'onStdout'>,
  ignoredUntrackedPaths: readonly string[]
): Promise<boolean> {
  const ignored = new Set(
    ignoredUntrackedPaths
      .map((entry) =>
        entry
          .trim()
          .replace(/^[\\/]+/, '')
          .replace(/\\/g, '/')
      )
      .filter((entry) => entry && !entry.split('/').includes('..'))
  )
  let carry = ''
  const { stoppedEarly } = await gitStreamStdout(
    // User ignore-submodules config must not hide edits from the dirty check.
    ['status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=none'],
    {
      ...execution,
      onStdout: (chunk) => {
        const entries = (carry + chunk).split('\0')
        carry = entries.pop() ?? ''
        // A rename's first field already blocks deletion, so its second path never needs parsing.
        return entries.some(
          (entry) => !(entry.startsWith('?? ') && ignored.has(entry.slice(3).replace(/\\/g, '/')))
        )
      }
    }
  )
  return stoppedEarly || carry.length > 0
}
