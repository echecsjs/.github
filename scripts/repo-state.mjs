/**
 * The git facts the release bot decides from. Everything is read from one ref
 * (`origin/main`), never from the working tree.
 */
import { execFileSync } from 'node:child_process';

import { findReleaseBarrier, parseLog } from './release-core.mjs';

/**
 * Read the release state of a full clone with tags. `baseVersion` is the
 * version in package.json at `ref`, and `commits` are those after the newest
 * release commit. A repository with neither a `vX.Y.Z` tag nor a `release:`
 * commit is unreleased: its `baseVersion` is null.
 *
 * @param {object} [options] Options.
 * @param {string} [options.cwd] Repository directory.
 * @param {string} [options.ref] Ref to read.
 * @returns {object} `{ baseSha, baseVersion, changelog, commits,
 *   latestTagVersion, manifest, packageName }`; `manifest` and `changelog`
 *   are the files byte for byte.
 */
export const readRepoState = ({ cwd = process.cwd(), ref = 'origin/main' } = {}) => {
  const git = (...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

  /** A file at a revision, or null when the revision does not have it. */
  const show = (revision, path) =>
    git('ls-tree', '--name-only', revision, '--', path) === ''
      ? null
      : git('show', `${revision}:${path}`);

  const versionAt = (revision) => {
    try {
      return JSON.parse(show(revision, 'package.json') ?? '{}').version ?? null;
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  };

  const history = parseLog(git('log', '--format=%H%x09%s%x1f%b%x1e', ref));

  // First parent of every commit that touched package.json ('' for the root).
  const parents = new Map(
    git('log', '--format=%H %P', ref, '--', 'package.json')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => line.split(' ')),
  );
  const barrier = findReleaseBarrier(history, ({ sha }) => {
    if (!parents.has(sha)) return false;
    const parent = parents.get(sha);
    return versionAt(sha) !== (parent ? versionAt(parent) : null);
  });

  const latestTagVersion =
    git('tag', '--list', 'v*')
      .split('\n')
      .map((tag) => /^v(\d+\.\d+\.\d+)$/.exec(tag.trim())?.[1])
      .filter((version) => version !== undefined)
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0] ?? null;

  const manifest = show(ref, 'package.json');
  let parsed = {};
  if (manifest !== null) {
    try {
      parsed = JSON.parse(manifest);
    } catch (error) {
      throw new Error(`package.json is not valid JSON: ${error.message}`, { cause: error });
    }
  }

  const released = latestTagVersion !== null || findReleaseBarrier(history) !== null;

  return {
    baseSha: barrier === null ? null : history[barrier.index].sha,
    baseVersion: released && typeof parsed.version === 'string' ? parsed.version : null,
    changelog: show(ref, 'CHANGELOG.md') ?? '',
    commits: barrier === null ? history : history.slice(barrier.index + 1),
    latestTagVersion,
    manifest,
    packageName: typeof parsed.name === 'string' ? parsed.name : null,
  };
};
