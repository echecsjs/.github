/**
 * Release PR bot orchestrator: glues the pure decision core
 * (`release-core.mjs`) to git and the GitHub REST API (`gh api`). It runs
 * inside GitHub Actions on the caller repository's checkout (env `GH_TOKEN`,
 * cwd = the package repository, full clone with tags) and has zero runtime
 * dependencies.
 *
 * Every run prints one decision line to stdout before any side effect, exits
 * 0 on every decided action, and exits non-zero only when a git or `gh api`
 * command fails. Release commits are created through the Git Data API with
 * author and committer fields omitted, so GitHub signs them (Verified).
 *
 * Usage: node scripts/release-pr.mjs [--dry-run] [--probe] [--probe-hold]
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { decideAction, findReleaseBarrier, parseLog } from './release-core.mjs';

/** Branch the bot reads history from and release PRs target. */
const BASE_BRANCH = 'main';

/** Git author name GitHub stamps on commits the bot creates through the API. */
const BOT_AUTHOR = 'github-actions[bot]';

/** Committer names GitHub stamps on those same commits. */
const BOT_COMMITTERS = new Set([BOT_AUTHOR, 'GitHub']);

/** GitHub login the bot's comments are posted as. */
const BOT_LOGIN = 'github-actions[bot]';

/** `<!-- release-bot:<key> -->` marker embedded in bot-written bodies. */
const MARKER_PATTERN = /<!-- release-bot:(\S+) -->/g;

/** Marker of the bot's single defer comment on a human-owned PR. */
const DEFER_MARKER = '<!-- release-bot:defer -->';

/** File name of the 🚀 Release workflow that publishes a merged release. */
const PUBLISH_WORKFLOW_FILE = 'release.yml';

/** Branch, path, commit subject and title of the mechanism probe. */
const PROBE_BRANCH = 'probe/api-signing';
const PROBE_PATH = '.github/release-bot-probe.tmp';
const PROBE_SUBJECT = 'chore: release-bot probe';
const PROBE_TITLE = 'chore: release-bot mechanism probe';

/** Closing line of every release PR body. */
const MERGE_NOTE = 'Merging publishes via the existing 🚀 Release workflow.';

/** Usage text printed by `--help` and on a usage error. */
const USAGE = `Usage: node scripts/release-pr.mjs [--dry-run] [--probe] [--probe-hold]

Maintains the signed release/x.y.z pull request of the repository checked out
in the current directory (GitHub Actions: GH_TOKEN, GITHUB_REPOSITORY, full
clone with tags). Exits 0 on every decided action and non-zero only when a git
or GitHub API command fails.

  --dry-run     open a new release PR, print the head commit's verification
                payload, then close the PR and delete the branch; anything that
                would touch an existing PR or branch is only printed
  --probe       mechanism probe: one Git Data API commit on probe/api-signing
                and a PR for it, print its verification payload, then clean up
  --probe-hold  with --probe only (spike): leave the probe PR and branch open
                so pending runs can be approved; the next unheld probe
                force-updates them and cleans up
  --help        print this text and exit 0

Nothing here ever publishes; every mode cleans up, except a held probe.`;

/** A command-line usage error: an unknown argument or a bad flag pairing. */
class UsageError extends Error {}

/** Print one workflow-summary-friendly line. */
const summary = (message) => console.log(`release-pr: ${message}`);

/** First seven characters of a SHA, for human-facing lines. */
const shortSha = (sha) => sha.slice(0, 7);

/**
 * Run a command and return its stdout. A non-zero exit becomes an Error whose
 * message names the command line and carries stderr, so every failure says
 * what failed.
 *
 * @param {string} command Executable to run.
 * @param {string[]} args Arguments.
 * @param {object} [options] Options.
 * @param {string} [options.input] Stdin for the child.
 * @returns {string} Stdout.
 */
const run = (command, args, { input } = {}) => {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      env: { ...process.env, GH_PROMPT_DISABLED: '1' },
      input,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    const detail = String(error.stderr ?? '').trim();
    const code = error.status ?? error.signal ?? 'unknown';
    throw new Error(
      `${command} ${args.join(' ')} failed (exit ${code})${detail ? `: ${detail}` : ''}`,
      { cause: error },
    );
  }
};

/** Run a git command and return its trimmed stdout. */
const git = (...args) => run('git', args).trim();

/**
 * Call the GitHub REST API through `gh api` and return the parsed response
 * (null for an empty body such as a 204). `body` is sent as JSON on stdin;
 * `paginate` collects every page of a list endpoint into one array.
 *
 * @param {string} path Endpoint path, e.g. `'repos/echecsjs/pgn/pulls'`.
 * @param {object} [options] Options.
 * @param {object} [options.body] JSON request body.
 * @param {string} [options.method] HTTP method.
 * @param {boolean} [options.paginate] Follow pagination links.
 * @returns {any} Parsed response.
 */
const api = (path, { body, method = 'GET', paginate = false } = {}) => {
  const args = ['api', path, '--method', method];
  if (paginate) args.push('--paginate', '--slurp');
  if (body !== undefined) args.push('--input', '-');
  const stdout = run('gh', args, { input: body === undefined ? undefined : JSON.stringify(body) });
  if (stdout.trim() === '') return null;
  const parsed = JSON.parse(stdout);
  return paginate ? parsed.flat() : parsed;
};

/**
 * Read a text file from the cwd, or null when it does not exist.
 *
 * @param {string} path File path.
 * @returns {string | null} Contents, or null.
 */
const readOptional = (path) => {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

/**
 * The repository as `owner/name`: `GITHUB_REPOSITORY` in Actions, else parsed
 * from the `origin` remote URL.
 *
 * @returns {string} Repository slug.
 */
const resolveRepo = () => {
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  const url = git('remote', 'get-url', 'origin');
  const match = /^(?:git@github\.com:|https?:\/\/github\.com\/)([^/]+\/[^/]+?)(?:\.git)?$/.exec(
    url,
  );
  if (match === null) throw new Error(`cannot derive owner/name from the origin remote: ${url}`);
  return match[1];
};

/**
 * Versions of the `vX.Y.Z` tags in the checkout, newest first.
 *
 * @returns {string[]} Versions.
 */
const listTagVersions = () =>
  git('tag', '--list', 'v*')
    .split('\n')
    .map((tag) => /^v(\d+\.\d+\.\d+)$/.exec(tag.trim())?.[1])
    .filter((version) => version !== undefined)
    .sort((a, b) => {
      const [aMajor, aMinor, aPatch] = a.split('.').map(Number);
      const [bMajor, bMinor, bPatch] = b.split('.').map(Number);
      return bMajor - aMajor || bMinor - aMinor || bPatch - aPatch;
    });

/**
 * The version an open pull request proposes: parsed from its `release/x.y.z`
 * head branch, else from its `release: @scope@x.y.z` title (the release-commit
 * subject shape), else the empty string.
 *
 * @param {object} pull Pull request as returned by the pulls API.
 * @returns {string} Version, or `''`.
 */
const versionOf = (pull) => {
  const fromBranch = /^release\/(\d+\.\d+\.\d+)$/.exec(pull.head.ref);
  if (fromBranch !== null) return fromBranch[1];
  const fromTitle = findReleaseBarrier([{ body: '', sha: '', subject: pull.title }]);
  return fromTitle === null ? '' : fromTitle.version;
};

/**
 * The last `<!-- release-bot:<key> -->` marker in a body, or `''` when the
 * body carries none (a human-made PR).
 *
 * @param {string} body PR or comment body.
 * @returns {string} Content key.
 */
const contentKeyIn = (body) => [...body.matchAll(MARKER_PATTERN)].at(-1)?.[1] ?? '';

/**
 * The open pull requests from a `<prefix>` branch of this repository into the
 * base branch. Anything else (forks above all, whose authors control the commit
 * metadata) is invisible to the bot.
 *
 * @param {string} repo Repository slug.
 * @param {string} prefix Head branch prefix, `'release/'` or `'probe/'`.
 * @returns {object[]} Pull requests as returned by the pulls API.
 */
const listOpenPRs = (repo, prefix) => {
  const pulls = api(`repos/${repo}/pulls?state=open&per_page=100`, { paginate: true });
  return pulls.filter(
    (pull) =>
      pull.head.ref.startsWith(prefix) &&
      pull.head.repo?.full_name.toLowerCase() === repo.toLowerCase() &&
      pull.base.ref === BASE_BRANCH,
  );
};

/**
 * A commit as returned by the commits API.
 *
 * @param {string} repo Repository slug.
 * @param {string} sha Commit SHA.
 * @returns {object} Commit.
 */
const getCommit = (repo, sha) => api(`repos/${repo}/commits/${sha}`);

/**
 * Whether the bot created this commit. The author alone proves nothing (amend
 * and rebase keep it), so the committer must match too and GitHub must have
 * verified the signature. Anything missing means no.
 *
 * @param {object} response Commit as returned by the commits API.
 * @returns {boolean} Whether the commit is the bot's.
 */
const isBotCommit = ({ commit }) =>
  commit.author?.name === BOT_AUTHOR &&
  BOT_COMMITTERS.has(commit.committer?.name) &&
  commit.verification?.verified === true;

/**
 * The open `release/*` pull request the bot tracks: the oldest when several are
 * open. `botOwned` is true when the branch tip is the bot's own commit.
 *
 * @param {string} repo Repository slug.
 * @returns {object | null} `{ botOwned, contentKey, number, ref, version }`, or null.
 */
const findOpenPR = (repo) => {
  const tracked = listOpenPRs(repo, 'release/');
  if (tracked.length === 0) return null;
  const pull = tracked.reduce((oldest, current) =>
    current.number < oldest.number ? current : oldest,
  );
  return {
    botOwned: isBotCommit(getCommit(repo, pull.head.sha)),
    contentKey: contentKeyIn(pull.body ?? ''),
    number: pull.number,
    ref: pull.head.ref,
    version: versionOf(pull),
  };
};

/**
 * Gather everything `decideAction` needs. The barrier is the newest release
 * commit; without one the base version falls back to the newest `v*` tag.
 * A repository with neither is unreleased: since the decision is then
 * `unreleased` whatever else is true, the file reads and the API round-trip
 * are skipped (a repository that fresh may not even have a CHANGELOG.md).
 *
 * @returns {object} State plus `baseSha`, `manifest` (raw package.json) and
 *   `packageName`/`packageVersion` for the orchestrator's own use.
 */
const gatherState = () => {
  const repo = resolveRepo();
  const history = parseLog(git('log', '--format=%H%x09%s%x1f%b%x1e', `origin/${BASE_BRANCH}`));
  const barrier = findReleaseBarrier(history);
  const tags = listTagVersions();
  const state = {
    baseSha: barrier === null ? null : history[barrier.index].sha,
    baseVersion: barrier === null ? (tags[0] ?? null) : barrier.version,
    changelog: '',
    commits: barrier === null ? history : history.slice(barrier.index + 1),
    date: new Date().toISOString().slice(0, 10),
    latestTagVersion: tags[0] ?? null,
    manifest: null,
    openPR: null,
    packageName: null,
    packageVersion: null,
    repo,
  };
  if (state.baseVersion === null) return state;
  state.manifest = readOptional('package.json');
  if (state.manifest !== null) {
    let manifest;
    try {
      manifest = JSON.parse(state.manifest);
    } catch (error) {
      throw new Error(`package.json is not valid JSON: ${error.message}`, { cause: error });
    }
    state.packageName = typeof manifest.name === 'string' ? manifest.name : null;
    state.packageVersion = typeof manifest.version === 'string' ? manifest.version : null;
  }
  state.changelog = readOptional('CHANGELOG.md') ?? '';
  state.openPR = findOpenPR(repo);
  return state;
};

/**
 * `package.json` text with its top-level `version` replaced, every other byte
 * preserved. The top-level key is the least indented `"version"` line.
 *
 * @param {string} text package.json contents.
 * @param {string} version New version.
 * @returns {string} Updated contents.
 */
const withVersion = (text, version) => {
  const field = /^([ \t]*)"version"([ \t]*:[ \t]*")([^"]*)(")/gm;
  const top = [...text.matchAll(field)].sort((a, b) => a[1].length - b[1].length)[0];
  if (top === undefined) throw new Error('package.json has no "version" field');
  return [
    text.slice(0, top.index),
    `${top[1]}"version"${top[2]}${version}${top[4]}`,
    text.slice(top.index + top[0].length),
  ].join('');
};

/**
 * The files a release commit changes: the regenerated CHANGELOG.md and, when
 * the repository has one, package.json with the bumped version.
 *
 * @param {object} state Gathered state.
 * @param {object} plan Release plan.
 * @returns {{ content: string, path: string }[]} Files.
 */
const releaseFiles = (state, plan) => {
  const files = [{ content: plan.changelogOut, path: 'CHANGELOG.md' }];
  if (state.manifest !== null) {
    files.push({ content: withVersion(state.manifest, plan.version), path: 'package.json' });
  }
  return files;
};

/**
 * Subject of a release commit (and title of its PR): `release: @scope@x.y.z`.
 * An unscoped or missing package name falls back to `@echecs/<repository>`.
 *
 * @param {object} state Gathered state.
 * @param {string} version Version being cut.
 * @returns {string} Subject.
 */
const releaseSubject = (state, version) => {
  const name = state.packageName?.startsWith('@')
    ? state.packageName
    : `@echecs/${state.repo.split('/')[1]}`;
  return `release: ${name}@${version}`;
};

/**
 * Create a commit on top of `origin/main` through the Git Data API: one blob
 * per file, a tree based on main's tree, then the commit. Author and
 * committer are deliberately omitted — that is what makes GitHub sign the
 * commit itself (Verified); any override forfeits the badge.
 *
 * @param {string} repo Repository slug.
 * @param {{ content: string, path: string }[]} files Files the commit changes.
 * @param {string} message Commit message.
 * @returns {string} The new commit's SHA.
 */
const createCommit = (repo, files, message) => {
  const [headSha, baseTree] = git(
    'rev-parse',
    `origin/${BASE_BRANCH}`,
    `origin/${BASE_BRANCH}^{tree}`,
  ).split('\n');
  const tree = files.map((file) => ({
    mode: '100644',
    path: file.path,
    sha: api(`repos/${repo}/git/blobs`, {
      body: { content: file.content, encoding: 'utf-8' },
      method: 'POST',
    }).sha,
    type: 'blob',
  }));
  const treeSha = api(`repos/${repo}/git/trees`, {
    body: { base_tree: baseTree, tree },
    method: 'POST',
  }).sha;
  return api(`repos/${repo}/git/commits`, {
    body: { message, parents: [headSha], tree: treeSha },
    method: 'POST',
  }).sha;
};

/**
 * The SHA `refs/heads/<branch>` points at, or null when the branch is absent.
 *
 * @param {string} repo Repository slug.
 * @param {string} branch Branch name.
 * @returns {string | null} Tip SHA.
 */
const findRef = (repo, branch) =>
  api(`repos/${repo}/git/matching-refs/heads/${branch}`).find(
    (entry) => entry.ref === `refs/heads/${branch}`,
  )?.object.sha ?? null;

/**
 * Whether a branch the bot is about to write has a tip that is not its own,
 * saying so loudly when it does. Checked before anything is written.
 *
 * @param {string} repo Repository slug.
 * @param {string} branch Branch name.
 * @returns {boolean} Whether the run must leave the branch alone.
 */
const isBlocked = (repo, branch) => {
  const tip = findRef(repo, branch);
  if (tip === null || isBotCommit(getCommit(repo, tip))) return false;
  summary(
    `⚠️ BLOCKED — refs/heads/${branch} tip ${shortSha(tip)} is not a bot commit; nothing was written. Rename or delete the branch to let the release bot continue.`,
  );
  return true;
};

/**
 * Create `refs/heads/<branch>` at `sha`; fails when the branch already exists.
 *
 * @param {string} repo Repository slug.
 * @param {string} branch Branch name.
 * @param {string} sha Commit to point at.
 */
const createRef = (repo, branch, sha) =>
  api(`repos/${repo}/git/refs`, { body: { ref: `refs/heads/${branch}`, sha }, method: 'POST' });

/**
 * Point `refs/heads/<branch>` at `sha`: create the ref, or force-move it when
 * it already exists and its tip is the bot's own commit (a leftover from a
 * closed PR or a previous probe). The tip is checked again here in case someone
 * pushed since `isBlocked`.
 *
 * @param {string} repo Repository slug.
 * @param {string} branch Branch name.
 * @param {string} sha Commit to point at.
 */
const upsertRef = (repo, branch, sha) => {
  const tip = findRef(repo, branch);
  if (tip === null) {
    createRef(repo, branch, sha);
    return;
  }
  if (!isBotCommit(getCommit(repo, tip))) {
    throw new Error(
      `refs/heads/${branch} tip ${shortSha(tip)} is not a bot commit — refusing to force-update it`,
    );
  }
  api(`repos/${repo}/git/refs/heads/${branch}`, { body: { force: true, sha }, method: 'PATCH' });
};

/**
 * Open a pull request against the base branch.
 *
 * @param {string} repo Repository slug.
 * @param {object} pr `{ body, head, title }`.
 * @returns {number} PR number.
 */
const openPR = (repo, { body, head, title }) =>
  api(`repos/${repo}/pulls`, {
    body: { base: BASE_BRANCH, body, head, title },
    method: 'POST',
  }).number;

/**
 * Close a pull request.
 *
 * @param {string} repo Repository slug.
 * @param {number} number PR number.
 */
const closePR = (repo, number) =>
  api(`repos/${repo}/pulls/${number}`, { body: { state: 'closed' }, method: 'PATCH' });

/**
 * Post a comment on a pull request (the issues API).
 *
 * @param {string} repo Repository slug.
 * @param {number} number PR number.
 * @param {string} body Comment body.
 * @returns {object} Created comment.
 */
const commentPR = (repo, number, body) =>
  api(`repos/${repo}/issues/${number}/comments`, { body: { body }, method: 'POST' });

/**
 * Delete a branch this run wrote, but only while it still points at the commit
 * this run created; otherwise leave it and say so.
 *
 * @param {string} repo Repository slug.
 * @param {string} branch Branch name.
 * @param {string} sha Commit this run created.
 */
const deleteOwnRef = (repo, branch, sha) => {
  const tip = findRef(repo, branch);
  if (tip !== sha) {
    const found = tip === null ? 'it is already gone' : `it moved to ${shortSha(tip)}`;
    summary(`left refs/heads/${branch} alone: ${found} (this run created ${shortSha(sha)})`);
    return;
  }
  api(`repos/${repo}/git/refs/heads/${branch}`, { method: 'DELETE' });
  summary(`deleted refs/heads/${branch}`);
};

/**
 * Body of a release PR: the changelog section in output order, the content
 * key marker, and the publish note.
 *
 * @param {object} plan Release plan.
 * @param {string} contentKey The plan's content key.
 * @returns {string} PR body.
 */
const renderBody = (plan, contentKey) =>
  [plan.section, '', `<!-- release-bot:${contentKey} -->`, '', MERGE_NOTE].join('\n');

/**
 * Cut a release: create its commit and point `release/<version>` at it.
 *
 * @param {object} state Gathered state.
 * @param {object} plan Release plan.
 * @param {Function} [writeRef] `upsertRef`, or `createRef` to never move a ref.
 * @returns {{ branch: string, sha: string }} Branch name and commit SHA.
 */
const cutRelease = (state, plan, writeRef = upsertRef) => {
  const branch = `release/${plan.version}`;
  const sha = createCommit(
    state.repo,
    releaseFiles(state, plan),
    releaseSubject(state, plan.version),
  );
  writeRef(state.repo, branch, sha);
  return { branch, sha };
};

/**
 * Print a commit's verification payload — the signature-specific signal the
 * spike asserts on.
 *
 * @param {string} repo Repository slug.
 * @param {string} sha Commit SHA.
 */
const printVerification = (repo, sha) => {
  const { verification } = getCommit(repo, sha).commit;
  summary(`head ${sha} verification: ${JSON.stringify(verification)}`);
};

/**
 * Cleanup of a dry run or probe: close the PR, if one was opened, and delete
 * the branch. Nothing is ever published.
 *
 * @param {string} repo Repository slug.
 * @param {object} pr `{ branch, number, sha }`; `number` may be undefined.
 */
const tearDown = (repo, { branch, number, sha }) => {
  try {
    if (number !== undefined) {
      closePR(repo, number);
      summary(`closed PR #${number}`);
    }
  } finally {
    deleteOwnRef(repo, branch, sha);
  }
};

/**
 * Run `work`, then `cleanup` whether or not it succeeded. A cleanup failure
 * never replaces the error `work` threw.
 *
 * @param {Function} work Steps that may throw.
 * @param {Function} cleanup Teardown.
 */
const withCleanup = (work, cleanup) => {
  let succeeded = false;
  try {
    work();
    succeeded = true;
  } finally {
    try {
      cleanup();
    } catch (error) {
      if (succeeded) throw error;
      summary(`cleanup failed too: ${error.message}`);
    }
  }
};

/**
 * Mechanism probe: one API-created commit writing a scratch file on
 * `probe/api-signing`, moved onto that branch (created, or force-updated when
 * a previous probe left it behind) with a PR for it — reused when one is
 * already open. Prints the head commit's verification payload, then cleans
 * up — unless `hold` is set, in which case the PR and branch stay open so a
 * human can approve the pending runs; the next unheld probe finds them,
 * force-updates and cleans up. Proves the signing route end to end without
 * touching release state.
 *
 * @param {string} repo Repository slug.
 * @param {object} flags `{ dryRun, probeHold }`.
 */
const runProbe = (repo, { dryRun, probeHold }) => {
  const body = [
    'Mechanism probe for the release bot: its commit was created through the Git Data API with no author or committer fields, so GitHub signs it (**Verified**).',
    '',
    'The PR also shows whether CI waits for workflow approval. Nothing is published; the probe PR and its branch are cleaned up automatically.',
    '',
    '<!-- release-bot:probe -->',
  ].join('\n');
  if (isBlocked(repo, PROBE_BRANCH)) return;
  const held = listOpenPRs(repo, 'probe/').find((pull) => pull.head.ref === PROBE_BRANCH);
  if (dryRun && (held !== undefined || findRef(repo, PROBE_BRANCH) !== null)) {
    summary(
      `dry-run: would force-update the existing refs/heads/${PROBE_BRANCH} and its probe PR; nothing was written`,
    );
    return;
  }
  const content = `release-bot probe ${new Date().toISOString()}\n`;
  const sha = createCommit(repo, [{ content, path: PROBE_PATH }], PROBE_SUBJECT);
  const writeRef = dryRun ? createRef : upsertRef;
  writeRef(repo, PROBE_BRANCH, sha);
  // A probe PR left open by `--probe-hold` is reused: GitHub refuses a second
  // PR for the same branch.
  let number = held?.number;
  const publish = () => {
    number ??= openPR(repo, { body, head: PROBE_BRANCH, title: PROBE_TITLE });
    summary(
      `${held === undefined ? 'opened' : 'updated'} probe PR #${number} from ${PROBE_BRANCH} (head ${sha})`,
    );
    printVerification(repo, sha);
  };
  if (probeHold) {
    publish();
    summary(
      `probe held: PR #${number} left open for run approval; next unheld probe will update and clean up`,
    );
    return;
  }
  withCleanup(publish, () => tearDown(repo, { branch: PROBE_BRANCH, number, sha }));
};

/**
 * The loud warning of an incomplete release.
 *
 * @param {string} version Version that was merged but never published.
 * @returns {string} Warning sentence.
 */
const incompleteWarning = (version) =>
  `⚠️ release ${version} was merged but never published — re-run the 🚀 Release workflow.`;

/**
 * Outcome of the 🚀 Release workflow run for a release commit: `published` is
 * true on success, false on a failed conclusion or no run at all, and null
 * while a run is pending. A query failure (e.g. a token without `actions`
 * read) degrades to null — the enrichment must never fail a healthy run.
 *
 * @param {string} repo Repository slug.
 * @param {string} sha Release commit SHA.
 * @returns {{ published: boolean | null, detail: string }} Outcome.
 */
const publishOutcome = (repo, sha) => {
  let runs;
  try {
    runs = api(
      `repos/${repo}/actions/workflows/${PUBLISH_WORKFLOW_FILE}/runs?head_sha=${sha}&per_page=5`,
    ).workflow_runs;
  } catch (error) {
    return {
      detail: `could not query the 🚀 Release workflow (${error.message})`,
      published: null,
    };
  }
  const run = runs[0];
  if (run === undefined) {
    return { detail: 'no 🚀 Release run found for the release commit', published: false };
  }
  if (run.status !== 'completed') {
    return { detail: `🚀 Release run ${run.id} is ${run.status}`, published: null };
  }
  if (run.conclusion === 'success') {
    return { detail: `🚀 Release run ${run.id} succeeded`, published: true };
  }
  return { detail: `🚀 Release run ${run.id} concluded ${run.conclusion}`, published: false };
};

/**
 * Human-facing state facts shared by the decision lines.
 *
 * @param {object} state Gathered state.
 * @returns {string} Comma-separated facts.
 */
const describeState = (state) =>
  [
    `base ${state.baseVersion ?? 'none'}`,
    `tag ${state.latestTagVersion === null ? 'none' : `v${state.latestTagVersion}`}`,
    `package.json ${state.packageVersion ?? 'n/a'}`,
    `${state.commits.length} commit(s) since base`,
    state.openPR === null ? 'no open PR' : `open PR #${state.openPR.number}`,
  ].join(', ');

/**
 * Keep exactly one defer comment on a human-owned PR: patch the bot's own
 * marked comment in place, post one only when none exists, and write nothing
 * when the comment is already current. Repeated runs never duplicate.
 *
 * @param {string} repo Repository slug.
 * @param {number} number PR number.
 * @param {string} body Intended comment body.
 */
const maintainDeferComment = (repo, number, body) => {
  const comments = api(`repos/${repo}/issues/${number}/comments?per_page=100`, { paginate: true });
  const own = comments.find(
    (entry) => entry.user?.login === BOT_LOGIN && entry.body.includes(DEFER_MARKER),
  );
  if (own === undefined) {
    commentPR(repo, number, body);
    summary(`posted defer comment on PR #${number}`);
    return;
  }
  if (own.body === body) {
    summary(`defer comment on PR #${number} is already current`);
    return;
  }
  api(`repos/${repo}/issues/comments/${own.id}`, { body: { body }, method: 'PATCH' });
  summary(`updated defer comment on PR #${number}`);
};

/**
 * What a dry run only describes: every write that would touch a PR or branch
 * the run did not create.
 *
 * @param {object} action Action from `decideAction`.
 * @returns {string} Description.
 */
const describeWrites = (action) => {
  switch (action.type) {
    case 'open':
      return `force-update the existing refs/heads/release/${action.plan.version} and open a PR`;
    case 'update':
      return `force-update refs/heads/release/${action.plan.version}, then edit and comment on PR #${action.number}`;
    case 'reopen':
      return `push refs/heads/release/${action.plan.version}, close PR #${action.closeNumber} and open its replacement`;
    case 'close-stale':
      return `comment on and close PR #${action.number}`;
    default:
      return `post or update the defer comment on PR #${action.number}`;
  }
};

/**
 * Execute a decided action; the decision line has already been printed.
 *
 * @param {object} action Action from `decideAction`.
 * @param {object} state Gathered state.
 * @param {boolean} dryRun Whether to write only what the run can tear down.
 */
const execute = (action, state, dryRun) => {
  const { repo } = state;
  // `noop`, `unreleased` and `incomplete` are print-only decisions: their line
  // (the loud warning included) has already been printed.
  if (['noop', 'unreleased', 'incomplete'].includes(action.type)) return;
  if (action.plan !== undefined && isBlocked(repo, `release/${action.plan.version}`)) return;
  // Only an `open` onto an absent branch creates everything it touches.
  if (
    dryRun &&
    (action.type !== 'open' || findRef(repo, `release/${action.plan.version}`) !== null)
  ) {
    summary(`dry-run: would ${describeWrites(action)}; nothing was written`);
    return;
  }
  switch (action.type) {
    case 'open': {
      const { branch, sha } = cutRelease(state, action.plan, dryRun ? createRef : upsertRef);
      let number;
      const publish = () => {
        number = openPR(repo, {
          body: renderBody(action.plan, action.contentKey),
          head: branch,
          title: releaseSubject(state, action.plan.version),
        });
        summary(`opened PR #${number} from ${branch} (head ${sha})`);
        if (dryRun) printVerification(repo, sha);
      };
      if (dryRun) withCleanup(publish, () => tearDown(repo, { branch, number, sha }));
      else publish();
      return;
    }
    case 'update': {
      const { branch, sha } = cutRelease(state, action.plan);
      api(`repos/${repo}/pulls/${action.number}`, {
        body: { body: renderBody(action.plan, action.contentKey) },
        method: 'PATCH',
      });
      commentPR(
        repo,
        action.number,
        `Updated with the latest release-worthy changes on \`${BASE_BRANCH}\` (content key \`${action.contentKey}\`, head ${shortSha(sha)}).`,
      );
      summary(`updated PR #${action.number} from ${branch} (head ${sha})`);
      return;
    }
    case 'reopen': {
      const { branch, sha } = cutRelease(state, action.plan);
      // Close the old PR before opening the new one, so a failure midway
      // leaves "no open PR" — a state the next run handles with `open`.
      closePR(repo, action.closeNumber);
      const number = openPR(repo, {
        body: renderBody(action.plan, action.contentKey),
        head: branch,
        title: releaseSubject(state, action.plan.version),
      });
      commentPR(
        repo,
        action.closeNumber,
        `Superseded by #${number} — the pending release moved to ${action.plan.version}.`,
      );
      summary(
        `closed PR #${action.closeNumber}, opened PR #${number} from ${branch} (head ${sha})`,
      );
      return;
    }
    case 'close-stale': {
      commentPR(repo, action.number, `Closing this PR: ${action.reason}.`);
      closePR(repo, action.number);
      summary(`closed PR #${action.number} (${action.reason})`);
      return;
    }
    case 'defer': {
      const body = [
        `The tip of \`${state.openPR.ref}\` is not a bot commit, so the release bot leaves this PR to you — it never force-updates a branch it doesn't own.`,
        '',
        `Release-worthy commits on \`${BASE_BRANCH}\` since the last release:`,
        ...action.newCommits.map((commit) => `- ${shortSha(commit.sha)} ${commit.subject}`),
        '',
        DEFER_MARKER,
      ].join('\n');
      maintainDeferComment(repo, action.number, body);
      return;
    }
    default:
      throw new Error(`unknown action type: ${action.type}`);
  }
};

/**
 * Failed-publish probe for runs with nothing to release: when the tag lags the
 * release commit, ask the 🚀 Release workflow what happened.
 *
 * @param {object} state Gathered state.
 * @returns {{ published: boolean | null, detail: string } | null} Outcome, or
 *   null when the tag is current.
 */
const laggingPublish = (state) =>
  state.latestTagVersion !== state.baseVersion && state.baseSha !== null
    ? publishOutcome(state.repo, state.baseSha)
    : null;

/**
 * The decision line printed before any side effect.
 *
 * @param {object} action Action from `decideAction`.
 * @param {object} state Gathered state.
 * @returns {string} Summary line.
 */
const describeAction = (action, state) => {
  const facts = describeState(state);
  switch (action.type) {
    case 'noop': {
      const outcome = laggingPublish(state);
      if (outcome?.published === false) {
        return `noop — ${incompleteWarning(state.baseVersion)} (${outcome.detail})`;
      }
      if (outcome?.published === null) {
        return `noop — nothing to do (${outcome.detail}; ${facts})`;
      }
      return `noop — nothing to do (${facts})`;
    }
    case 'unreleased':
      return `unreleased — no release commit or v* tag on origin/${BASE_BRANCH}; nothing to maintain (the Initial Release Protocol stays manual)`;
    case 'incomplete':
      return `${action.type} — ${incompleteWarning(action.version)} (${facts})`;
    case 'open':
      return `${action.type} — ${releaseSubject(state, action.plan.version)} (${action.plan.level}; ${facts})`;
    case 'update':
      return `${action.type} — ${releaseSubject(state, action.plan.version)} on PR #${action.number} (${action.plan.level}; content ${action.contentKey}; ${facts})`;
    case 'reopen':
      return `${action.type} — close PR #${action.closeNumber}, open ${releaseSubject(state, action.plan.version)} (${action.plan.level}; ${facts})`;
    case 'close-stale': {
      const outcome = laggingPublish(state);
      const warning =
        outcome?.published === false
          ? `${incompleteWarning(state.baseVersion)} (${outcome.detail}) `
          : '';
      return `${action.type} — ${warning}PR #${action.number}: ${action.reason} (${facts})`;
    }
    case 'defer':
      return `${action.type} — PR #${action.number} has a non-bot tip; commenting with ${action.newCommits.length} release-worthy commit(s) (${facts})`;
    default:
      return action.type;
  }
};

/**
 * Parse the command line.
 *
 * @param {string[]} argv Arguments after the script path.
 * @returns {{ dryRun: boolean, help: boolean, probe: boolean, probeHold: boolean }}
 *   Flags.
 * @throws {UsageError} On an unknown argument, or `--probe-hold` without
 *   `--probe` (`--help` answers any combination first).
 */
const parseArgs = (argv) => {
  const flags = { dryRun: false, help: false, probe: false, probeHold: false };
  for (const arg of argv) {
    if (arg === '--dry-run') flags.dryRun = true;
    else if (arg === '--probe') flags.probe = true;
    else if (arg === '--probe-hold') flags.probeHold = true;
    else if (arg === '--help' || arg === '-h') flags.help = true;
    else throw new UsageError(`unknown argument: ${arg}`);
  }
  if (flags.probeHold && !flags.probe && !flags.help) {
    throw new UsageError('--probe-hold requires --probe');
  }
  return flags;
};

/**
 * Entry point.
 *
 * @param {string[]} argv Arguments after the script path.
 * @returns {number} Exit code.
 */
const main = (argv) => {
  const flags = parseArgs(argv);
  if (flags.help) {
    console.log(USAGE);
    return 0;
  }
  if (flags.probe) {
    const repo = resolveRepo();
    const outcome = flags.probeHold
      ? `; held open (--probe-hold): the PR and branch stay for run approval`
      : ', then cleaning up';
    summary(`probe — creating one API commit on ${PROBE_BRANCH} in ${repo}${outcome}`);
    runProbe(repo, flags);
    return 0;
  }
  const state = gatherState();
  const action = decideAction(state);
  summary(describeAction(action, state));
  execute(action, state, flags.dryRun);
  return 0;
};

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  if (error instanceof UsageError) {
    console.error(`${error.message}\n\n${USAGE}`);
  } else {
    console.error(`release-pr: ✗ ${error.message}`);
  }
  process.exitCode = 1;
}
