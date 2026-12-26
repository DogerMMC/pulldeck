import fs from 'node:fs';
import path from 'node:path';
import { simpleGit, type SimpleGit } from 'simple-git';
import type { Logger } from 'pino';

export interface RemoteRef {
  sha: string;
  ref: string;
}

export interface CloneResult {
  dir: string;
  commit: string;
  commitMessage: string;
  changed: boolean;
}

export interface CommitInfo {
  sha: string;
  message: string;
  author?: string;
  date?: string;
}

/**
 * Git access for the daemon: `ls-remote` polling, optional build-context clone,
 * and commit metadata. All network operations are best-effort with clear errors
 * so the deploy state machine can report them.
 */
export class GitService {
  constructor(
    private readonly reposDir: string,
    private readonly logger: Logger,
  ) {
    fs.mkdirSync(reposDir, { recursive: true });
  }

  /** Resolve the current SHA of `branch` on the remote without cloning. */
  async lsRemote(repoUrl: string, branch: string): Promise<RemoteRef | undefined> {
    const git = simpleGit({ timeout: { block: 15_000 } });
    try {
      const output = await git.listRemote(['--heads', repoUrl, branch]);
      const line = output
        .split('\n')
        .map((row) => row.trim())
        .find((row) => row.length > 0);
      if (!line) return undefined;
      const [sha, ref] = line.split(/\s+/);
      if (!sha || !ref) return undefined;
      return { sha, ref };
    } catch (error) {
      this.logger.warn({ err: error, repoUrl, branch }, 'git ls-remote failed');
      throw error;
    }
  }

  /** Shallow clone/fetch of the repo into a per-app build directory. */
  async syncClone(appId: string, repoUrl: string, branch: string): Promise<CloneResult> {
    const dir = path.join(this.reposDir, appId);
    const before = fs.existsSync(path.join(dir, '.git')) ? await this.headCommit(dir).catch(() => undefined) : undefined;
    if (!fs.existsSync(path.join(dir, '.git'))) {
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      await simpleGit().clone(repoUrl, dir, ['--depth', '20', '--branch', branch, '--single-branch']);
    } else {
      const git: SimpleGit = simpleGit(dir);
      await git.fetch(['origin', branch, '--depth', '20']);
      await git.checkout(['-B', branch, `origin/${branch}`]);
      await git.reset(['--hard', `origin/${branch}`]);
    }
    const info = await this.headCommit(dir);
    return {
      dir,
      commit: info.sha,
      commitMessage: info.message,
      changed: before !== undefined && before.sha !== info.sha,
    };
  }

  async headCommit(dir: string): Promise<CommitInfo> {
    const git = simpleGit(dir);
    const log = await git.log({ maxCount: 1 });
    const latest = log.latest;
    if (!latest) throw new Error(`no commits in ${dir}`);
    return {
      sha: latest.hash,
      message: latest.message,
      author: latest.author_name,
      date: latest.date,
    };
  }

  /** Local working tree summary for a repository (used by desktop-adjacent features). */
  async status(dir: string): Promise<{
    branch: string;
    ahead: number;
    behind: number;
    changedFiles: string[];
    lastCommit?: CommitInfo;
  }> {
    const git = simpleGit(dir);
    const status = await git.status();
    let lastCommit: CommitInfo | undefined;
    try {
      lastCommit = await this.headCommit(dir);
    } catch {
      lastCommit = undefined;
    }
    return {
      branch: status.current ?? 'HEAD',
      ahead: status.ahead,
      behind: status.behind,
      changedFiles: status.files.map((file) => file.path),
      ...(lastCommit ? { lastCommit } : {}),
    };
  }

  async isRepo(dir: string): Promise<boolean> {
    try {
      return await simpleGit(dir).checkIsRepo();
    } catch {
      return false;
    }
  }
}
