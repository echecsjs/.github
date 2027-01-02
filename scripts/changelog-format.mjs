/**
 * Formats the generated CHANGELOG.md with the repository's own prettier
 * config, so it passes the `prettier --check` its CI runs.
 */
import { execFileSync } from 'node:child_process';

/** The prettier release the org repositories resolve, pinned exactly. */
export const PRETTIER_VERSION = '3.10.3';

/**
 * Run `text` through prettier as `CHANGELOG.md`. The subprocess downloads and
 * executes third-party code, so it gets no GitHub token.
 *
 * @param {string} text Changelog contents.
 * @param {object} [options] Options.
 * @param {string} [options.cwd] Repository whose prettier config applies.
 * @param {object} [options.env] Environment to derive the subprocess's from.
 * @param {Function} [options.exec] `execFileSync`.
 * @returns {string} Formatted contents.
 */
export const formatChangelog = (
  text,
  { cwd = process.cwd(), env = process.env, exec = execFileSync } = {},
) => {
  const childEnv = { ...env };
  delete childEnv.GH_TOKEN;
  delete childEnv.GITHUB_TOKEN;
  const args = ['--yes', `prettier@${PRETTIER_VERSION}`, '--stdin-filepath', 'CHANGELOG.md'];
  try {
    return exec('npx', args, {
      cwd,
      encoding: 'utf8',
      env: childEnv,
      input: text,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    const detail = String(error.stderr ?? '').trim();
    throw new Error(`npx ${args.join(' ')} failed${detail ? `: ${detail}` : ''}`, {
      cause: error,
    });
  }
};
