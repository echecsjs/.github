/**
 * A commit as parsed from `git log --format='%H%x09%s%x1f%b%x1e'` output.
 *
 * @typedef {object} Commit
 * @property {string} sha Full commit SHA.
 * @property {string} subject Commit subject (first line of the message).
 * @property {string} body Commit body; may be empty and may span lines.
 */

/** Conventional-commit subject: type, optional scope, optional breaking `!`. */
const SUBJECT_PATTERN =
  /^(feat|fix|perf|refactor|docs|chore|test|ci|build|style|revert)(?:\([^)]*\))?(\!)?:\s/;

/** Conventional-commit breaking-change footer, at the start of any body line. */
const BREAKING_PATTERN = /^BREAKING CHANGE:/m;

/** Subject of a bot-created release commit, e.g. `release: @echecs/pgn@5.0.2 (#835)`. */
const RELEASE_PATTERN = /^release: @[^@]+@(\d+\.\d+\.\d+)(?:\s+\(#\d+\))?$/;

/** Types that map to a patch-level release; all other types release nothing. */
const PATCH_TYPES = new Set(['fix', 'perf', 'refactor']);

/**
 * Parse `git log --format='%H%x09%s%x1f%b%x1e'` output into commits. Git
 * emits records newest → oldest; the returned array is chronological
 * (oldest → newest).
 *
 * @param {string} text Raw `git log` output.
 * @returns {Commit[]} Parsed commits, oldest first.
 */
export const parseLog = (text) =>
  text
    .split('\x1e')
    .map((record) => record.replace(/^\n+|\n+$/g, ''))
    .filter((record) => record !== '')
    .reverse()
    .map((record) => {
      const unitAt = record.indexOf('\x1f');
      const head = unitAt === -1 ? record : record.slice(0, unitAt);
      const body = unitAt === -1 ? '' : record.slice(unitAt + 1);
      const tabAt = head.indexOf('\t');
      return {
        body,
        sha: tabAt === -1 ? head : head.slice(0, tabAt),
        subject: tabAt === -1 ? '' : head.slice(tabAt + 1),
      };
    });

/**
 * Classify a commit's release impact per conventional commits: `feat!` or a
 * `BREAKING CHANGE:` body → major, `feat` → minor, `fix`/`perf`/`refactor` →
 * patch, every other type → no release.
 *
 * @param {Commit} commit Commit to classify.
 * @returns {'major' | 'minor' | 'patch' | null} Release level, or null for none.
 */
export const classifyCommit = (commit) => {
  const match = SUBJECT_PATTERN.exec(commit.subject);
  if (!match) return null;
  if (match[2] === '!' || BREAKING_PATTERN.test(commit.body)) return 'major';
  if (match[1] === 'feat') return 'minor';
  if (PATCH_TYPES.has(match[1])) return 'patch';
  return null;
};

/**
 * Bump a semver version string by one level, zeroing everything below it.
 *
 * @param {string} base Current version, e.g. `'5.0.2'`.
 * @param {'major' | 'minor' | 'patch'} level Level to bump.
 * @returns {string} The bumped version.
 */
export const nextVersion = (base, level) => {
  const [major, minor, patch] = base.split('.').map((part) => Number.parseInt(part, 10));
  if (level === 'major') return `${major + 1}.0.0`;
  if (level === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
};

/**
 * Find the newest release commit — the barrier separating the previous
 * release from pending work. `index` is the commit's position in the given
 * (oldest → newest) array.
 *
 * @param {Commit[]} commits Commits, oldest first.
 * @returns {{ version: string, index: number } | null} Version and index, or null.
 */
export const findReleaseBarrier = (commits) => {
  for (let index = commits.length - 1; index >= 0; index -= 1) {
    const match = RELEASE_PATTERN.exec(commits[index].subject);
    if (match) return { index, version: match[1] };
  }
  return null;
};
