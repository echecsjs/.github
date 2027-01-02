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
const BREAKING_PATTERN = /^BREAKING[ -]CHANGE:/m;

/** Subject of a bot-created release commit, e.g. `release: @echecs/pgn@5.0.2 (#835)`. */
const RELEASE_PATTERN = /^release: @[^@]+@(\d+\.\d+\.\d+)(?:\s+\(#\d+\))?$/;

/** Types that map to a patch-level release; all other types release nothing. */
const PATCH_TYPES = new Set(['fix', 'perf', 'refactor']);

/** Release levels `nextVersion` accepts. */
const LEVELS = new Set(['major', 'minor', 'patch']);

/** A plain `x.y.z` version. */
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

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
      const head = record.slice(0, unitAt);
      const tabAt = head.indexOf('\t');
      return {
        body: record.slice(unitAt + 1),
        sha: head.slice(0, tabAt),
        subject: head.slice(tabAt + 1),
      };
    });

/**
 * Classify a commit's release impact per conventional commits: `feat!` or a
 * `BREAKING CHANGE:`/`BREAKING-CHANGE:` body → major, `feat` → minor, `fix`/`perf`/`refactor` →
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
 * @throws {RangeError} On an unknown level or a base that is not `x.y.z`.
 */
export const nextVersion = (base, level) => {
  if (!VERSION_PATTERN.test(base)) throw new RangeError(`invalid base version: '${base}'`);
  if (!LEVELS.has(level)) throw new RangeError(`invalid release level: '${level}'`);
  const [major, minor, patch] = base.split('.').map((part) => Number.parseInt(part, 10));
  if (level === 'major') return `${major + 1}.0.0`;
  if (level === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
};

/**
 * The version a `release:` subject names.
 *
 * @param {string} subject Commit subject or PR title.
 * @returns {string | null} Version, or null for any other subject.
 */
export const releaseVersionOf = (subject) => RELEASE_PATTERN.exec(subject)?.[1] ?? null;

/**
 * Find the newest release commit — the barrier separating the previous
 * release from pending work: a `release:` subject, or any commit that changed
 * the package version (releases have also shipped as `feat!:` or `chore:`).
 * `index` is the commit's position in the given (oldest → newest) array.
 *
 * @param {Commit[]} commits Commits, oldest first.
 * @param {(commit: Commit) => boolean} [changesVersion] Whether the commit
 *   changed the `version` field of package.json.
 * @returns {{ index: number } | null} Index, or null.
 */
export const findReleaseBarrier = (commits, changesVersion = () => false) => {
  for (let index = commits.length - 1; index >= 0; index -= 1) {
    const commit = commits[index];
    if (releaseVersionOf(commit.subject) !== null || changesVersion(commit)) return { index };
  }
  return null;
};

/** Hand-written unreleased section heading, e.g. `## [Unreleased]`. */
const UNRELEASED_HEADING_PATTERN = /^## \[unreleased\]\s*$/i;

/** Keep a Changelog link-reference definition, e.g. `[5.0.2]: https://…`. */
const LINK_REF_PATTERN = /^\[([^\]]+)]:\s*(\S+)\s*$/;

/** The two lines of a definition prettier wrapped: label, then indented URL. */
const LINK_LABEL_PATTERN = /^\[([^\]]+)]:\s*$/;
const LINK_URL_PATTERN = /^\s+\S+\s*$/;

/** Inline code spans (captured, so `split` keeps them). */
const CODE_SPAN_PATTERN = /(`+[^`]*`+)/;

/** A `__x__` token, which prettier would rewrite to `**x**`. */
const DUNDER_PATTERN = /(?<![A-Za-z0-9])__[^\s_](?:\S*?[^\s_])?__(?![A-Za-z0-9])/;

/** Trailing pull-request reference on a commit subject, e.g. ` (#834)`. */
const PR_SUFFIX_PATTERN = /\s*\(#\d+\)\s*$/;

/** Conventional-commit type → Keep a Changelog section heading. */
const TYPE_TO_SECTION = { feat: 'Added', fix: 'Fixed', perf: 'Performance', refactor: 'Changed' };

/** Output order of generated `###` headings (org changelog template order). */
const SECTION_ORDER = ['Added', 'Changed', 'Performance', 'Fixed'];

/** Normalize text for the fuzzy duplicate check: lowercase, alphanumeric-only. */
const normalizeText = (text) => text.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Normalized subject length below which a commit can never be covered by a
 * hand-written entry: short subjects would substring-match almost any prose,
 * and a visible duplicate a human deletes in PR review is the safe bias.
 */
const MIN_COVER_LENGTH = 12;

/**
 * Whether a generated entry is covered by a hand-written Unreleased block:
 * its normalized text (PR suffix stripped) must reach the length floor and be
 * a substring of one normalized blank-line-separated block of the body.
 *
 * @param {string} text Generated entry text.
 * @param {string[]} blocks Normalized blocks of the Unreleased body.
 * @returns {boolean} Whether the entry is already covered.
 */
const isCovered = (text, blocks) => {
  const normalized = normalizeText(text.replace(PR_SUFFIX_PATTERN, ''));
  return normalized.length >= MIN_COVER_LENGTH && blocks.some((block) => block.includes(normalized));
};

/**
 * Normalized blank-line-separated blocks of a changelog body (a block's lines
 * are joined before normalizing, so wrapped hand-written entries still match).
 *
 * @param {string[]} lines Body lines.
 * @returns {string[]} One normalized string per block.
 */
const coverageBlocks = (lines) => {
  const blocks = [];
  let current = [];
  for (const line of lines) {
    if (line.trim() === '') {
      if (current.length > 0) blocks.push(current);
      current = [];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) blocks.push(current);
  return blocks.map((block) => normalizeText(block.join(' ')));
};

/** Copy of the lines with leading and trailing blank lines removed. */
const trimBlankEdges = (lines) => {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === '') start += 1;
  while (end > start && lines[end - 1].trim() === '') end -= 1;
  return lines.slice(start, end);
};

/**
 * The `- `-bulleted entries of a changelog body, in document order. Wrapped
 * continuation lines (indented) stay part of their entry's text verbatim; any
 * other line (blank, heading, prose) ends an open entry.
 *
 * @param {string[]} lines Body lines.
 * @returns {{ kind: 'unreleased', text: string }[]} Entries without the bullet.
 */
const unreleasedBulletEntries = (lines) => {
  const entries = [];
  let open = null;
  for (const line of lines) {
    if (line.startsWith('- ')) {
      open = [line.slice(2)];
      entries.push(open);
    } else if (open !== null && line.startsWith('  ')) {
      open.push(line);
    } else {
      open = null;
    }
  }
  return entries.map((entry) => ({ kind: 'unreleased', text: entry.join('\n') }));
};

/**
 * Last index of a `### <name>` heading in the lines, or -1.
 *
 * @param {string[]} lines Body lines.
 * @param {string} name Subsection name, e.g. `'Fixed'`.
 * @returns {number} Index of the last matching heading, or -1.
 */
const lastSubsectionAt = (lines, name) => {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index].trimEnd() === `### ${name}`) return index;
  }
  return -1;
};

/**
 * Index under the subsection heading at `headingAt` where entries append: after
 * its last non-blank line, before any trailing blank that separates it from the
 * next heading.
 *
 * @param {string[]} lines Body lines.
 * @param {number} headingAt Index of the `### <name>` heading.
 * @returns {number} Insertion index (may equal `lines.length`).
 */
const contentEndAfter = (lines, headingAt) => {
  let end = headingAt + 1;
  for (let index = headingAt + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith('### ') || lines[index].startsWith('## ')) break;
    if (lines[index].trim() !== '') end = index + 1;
  }
  return end;
};

/**
 * Wrap every word containing a `__x__` token in backticks, leaving existing
 * code spans and surrounding punctuation alone, so prettier cannot turn it
 * into bold.
 *
 * @param {string} text Commit subject text.
 * @returns {string} Markdown-safe text.
 */
const codeDunders = (text) =>
  text
    .split(CODE_SPAN_PATTERN)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part.replace(/\S+/g, (word) => {
            if (!DUNDER_PATTERN.test(word)) return word;
            let [, lead, core, trail] = /^([("'[{]*)(.*?)([.,:;!?"'\]}]*)$/.exec(word);
            if (lead.startsWith('(') && core.endsWith(')')) {
              core = core.slice(0, -1);
              trail = `)${trail}`;
            }
            return `${lead}\`${core}\`${trail}`;
          }),
    )
    .join('');

/**
 * Split the trailing link-reference footer off the changelog lines. A
 * definition prettier wrapped onto two lines stays one entry.
 *
 * @param {string[]} lines Changelog lines.
 * @returns {{ footerStart: number, refs: { label: string, text: string }[] }}
 *   Where the footer begins, and its definitions in order.
 */
const splitFooter = (lines) => {
  let footerStart = lines.length;
  const refs = [];
  while (footerStart > 0) {
    let size = 1;
    let label = LINK_REF_PATTERN.exec(lines[footerStart - 1])?.[1];
    if (label === undefined && LINK_URL_PATTERN.test(lines[footerStart - 1])) {
      size = 2;
      label = LINK_LABEL_PATTERN.exec(lines[footerStart - 2] ?? '')?.[1];
    }
    if (label === undefined) break;
    refs.unshift({ label, text: lines.slice(footerStart - size, footerStart).join('\n') });
    footerStart -= size;
  }
  return { footerStart, refs };
};

/**
 * Changelog entry text for a classified commit: the subject minus its
 * `type(scope)!: ` prefix. Breaking commits gain the org's `**BREAKING:**`
 * prefix; they always land in the `### Changed` section.
 *
 * @param {Commit} commit Classified commit.
 * @param {'major' | 'minor' | 'patch'} level The commit's release level.
 * @param {RegExpExecArray} match `SUBJECT_PATTERN` match of the subject.
 * @returns {string} Entry text, without the leading `- ` bullet.
 */
const entryTextFor = (commit, level, match) => {
  const text = codeDunders(commit.subject.slice(match[0].length).trim());
  return level === 'major' ? `**BREAKING:** ${text}` : text;
};

/**
 * A generated release plan: the bumped version, the highest triggered level,
 * the changelog text to place under the new `## [x.y.z]` heading (heading
 * excluded), the section's entries in output order, and the complete new
 * CHANGELOG.md text.
 *
 * @typedef {object} Plan
 * @property {string} version Bumped version, e.g. `'5.0.3'`.
 * @property {'major' | 'minor' | 'patch'} level Highest triggered release level.
 * @property {string} section Section text under the `## [x.y.z]` heading.
 * @property {{ kind: 'unreleased' | 'generated', text: string }[]} entries
 *   The section's bulleted entries: first the hand-written `[Unreleased]` ones
 *   (`unreleased`, consumed verbatim), then those derived from commit subjects
 *   (`generated`). With an `[Unreleased]` body this is not necessarily the
 *   order they appear in; `section` is the authority on layout.
 * @property {string} changelogOut Complete new CHANGELOG.md text.
 */

/**
 * Build the release plan: classify post-barrier commits, bump the version,
 * merge any hand-written `## [Unreleased]` section into the generated Keep a
 * Changelog section, splice the new `## [x.y.z] - <date>` section above the
 * first `## ` heading, and rewrite (or synthesize) the link-reference footer.
 * When an `[Unreleased]` section exists, its body is kept verbatim (subsections,
 * bullets, prose, duplicate subsection names, order) and uncovered generated
 * entries append under the last `### <Section>` matching their type — or as a
 * new subsection at the end of the body when none matches. A commit is covered
 * only when its normalized subject (PR suffix stripped) reaches the length
 * floor and is a substring of a normalized blank-line-separated body block.
 * Every synthesized compare URL composes from `repo` as
 * `https://github.com/${repo}/compare/…` — including the footer-less case,
 * where the whole block is synthesized.
 *
 * @param {object} input Input.
 * @param {Commit[]} input.commits Post-barrier commits, oldest → newest.
 * @param {string} input.baseVersion Version of the previous release.
 * @param {string} input.changelog Current CHANGELOG.md text.
 * @param {string} input.date Release date, e.g. `'2027-01-01'`.
 * @param {string} input.repo GitHub owner/name slug, e.g. `'echecsjs/pgn'`.
 * @returns {Plan | null} The plan, or null when no commit is release-worthy.
 */
export const planRelease = ({ baseVersion, changelog, commits, date, repo }) => {
  const parsed = commits
    .map((commit) => ({
      commit,
      level: classifyCommit(commit),
      match: SUBJECT_PATTERN.exec(commit.subject),
    }))
    // `classifyCommit` is non-null only for subjects `SUBJECT_PATTERN` matched.
    .filter(({ level }) => level !== null);
  if (parsed.length === 0) return null;

  const level = parsed.some((entry) => entry.level === 'major')
    ? 'major'
    : parsed.some((entry) => entry.level === 'minor')
      ? 'minor'
      : 'patch';
  const version = nextVersion(baseVersion, level);

  const generated = new Map();
  for (const entry of parsed) {
    const sectionName =
      entry.level === 'major' ? 'Changed' : (TYPE_TO_SECTION[entry.match[1]] ?? 'Changed');
    const texts = generated.get(sectionName) ?? [];
    texts.push(entryTextFor(entry.commit, entry.level, entry.match));
    generated.set(sectionName, texts);
  }

  const hadTrailingNewline = changelog.endsWith('\n');
  const lines = (hadTrailingNewline ? changelog.slice(0, -1) : changelog).split('\n');

  const { footerStart, refs } = splitFooter(lines);
  const nextHeading = (from) => {
    const at = lines.findIndex((line, index) => index >= from && line.startsWith('## '));
    return at === -1 || at > footerStart ? footerStart : at;
  };

  let headingIndex = lines.findIndex((line) => line.startsWith('## '));
  let isUnreleased = headingIndex !== -1 && UNRELEASED_HEADING_PATTERN.test(lines[headingIndex]);
  // An empty Unreleased section has nothing to consume: it stays, and the new
  // release goes below it.
  if (isUnreleased) {
    const end = nextHeading(headingIndex + 1);
    if (lines.slice(headingIndex + 1, end).every((line) => line.trim() === '')) {
      headingIndex = end;
      isUnreleased = false;
    }
  }

  const sectionEnd = isUnreleased ? nextHeading(headingIndex + 1) : footerStart;

  // Generated entries nobody hand-wrote yet, grouped by section.
  const blocks = isUnreleased ? coverageBlocks(lines.slice(headingIndex + 1, sectionEnd)) : [];
  const kept = new Map();
  for (const name of SECTION_ORDER) {
    const uncovered = (generated.get(name) ?? []).filter((text) => !isCovered(text, blocks));
    if (uncovered.length > 0) kept.set(name, uncovered);
  }

  let sectionLines;
  let generatedEntries;
  if (isUnreleased) {
    // Body-preserving merge: the hand-written body stays verbatim; uncovered
    // entries append under the last matching subsection, or as new subsections
    // at the end of the body.
    const bodyCore = trimBlankEdges(lines.slice(headingIndex + 1, sectionEnd));
    const insertions = new Map();
    const appended = [];
    generatedEntries = [];
    for (const [name, texts] of kept) {
      const entryLines = texts.map((text) => `- ${text}`);
      const headingAt = lastSubsectionAt(bodyCore, name);
      if (headingAt === -1) {
        appended.push([`### ${name}`, '', ...entryLines]);
      } else {
        const at = contentEndAfter(bodyCore, headingAt);
        // An empty subsection needs blank lines to set the entries apart.
        if (at === headingAt + 1) {
          entryLines.unshift('');
          if (at < bodyCore.length && bodyCore[at] !== '') entryLines.push('');
        }
        insertions.set(at, entryLines);
      }
      generatedEntries.push(...texts.map((text) => ({ kind: 'generated', text })));
    }
    sectionLines = [...bodyCore];
    for (const at of [...insertions.keys()].sort((a, b) => b - a)) {
      sectionLines.splice(at, 0, ...insertions.get(at));
    }
    for (const subsection of appended) {
      if (sectionLines.length > 0 && sectionLines[sectionLines.length - 1] !== '') {
        sectionLines.push('');
      }
      sectionLines.push(...subsection);
    }
    generatedEntries = [
      ...unreleasedBulletEntries(bodyCore),
      ...generatedEntries,
    ];
  } else {
    const merged = new Map(
      [...kept].map(([name, texts]) => [name, texts.map((text) => ({ kind: 'generated', text }))]),
    );
    const orderedNames = [...merged.keys()];
    sectionLines = [];
    for (const name of orderedNames) {
      if (sectionLines.length > 0) sectionLines.push('');
      sectionLines.push(`### ${name}`, '', ...merged.get(name).map(({ text }) => `- ${text}`));
    }
    generatedEntries = orderedNames.flatMap((name) => merged.get(name));
  }
  const section = sectionLines.join('\n');

  const hasHeading = headingIndex !== -1 && headingIndex < footerStart;
  const insertAt = hasHeading ? headingIndex : footerStart;
  const block = [`## [${version}] - ${date}`, '', ...section.split('\n'), ''];
  const head = lines.slice(0, insertAt);
  if (head.length > 0 && head[head.length - 1] !== '') block.unshift('');
  // The Unreleased section is consumed (replaced by the new section); without
  // one, the old content from the first heading onward is kept verbatim.
  const tailStart = isUnreleased ? sectionEnd : insertAt;
  const body = [...head, ...block, ...lines.slice(tailStart, footerStart)];
  if (body.length > 0 && body[body.length - 1] !== '') body.push('');

  const comparePrefix = `https://github.com/${repo}/compare/`;
  const footer = [
    `[unreleased]: ${comparePrefix}v${version}...HEAD`,
    `[${version}]: ${comparePrefix}v${baseVersion}...v${version}`,
    ...refs.filter(({ label }) => label.toLowerCase() !== 'unreleased').map(({ text }) => text),
  ];

  return {
    changelogOut: [...body, ...footer].join('\n') + (hadTrailingNewline ? '\n' : ''),
    entries: generatedEntries,
    level,
    section,
    version,
  };
};

/**
 * djb2 string hash (Bernstein's `hash = hash * 33 + c`) folded into 32-bit
 * unsigned space, rendered as lowercase hex. Deterministic across runs and
 * platforms.
 *
 * @param {string} text Text to hash.
 * @returns {string} Lowercase hex digest.
 */
const djb2Hex = (text) => {
  let hash = 5381;
  for (let index = 0; index < text.length; index += 1) {
    hash = (Math.imul(hash, 33) + text.charCodeAt(index)) >>> 0;
  }
  return hash.toString(16);
};

/**
 * Stable key identifying a plan's content, embedded in the PR body: the
 * version plus a djb2 hex hash of the changelog section. Same inputs → same
 * key; a version change always changes it and a section edit almost certainly
 * does (a 32-bit hash can collide), which is what the `update` decision relies
 * on.
 *
 * @param {Plan} plan Release plan.
 * @returns {string} Content key, e.g. `'5.0.3:9a7e42c7'`.
 */
export const contentKeyOf = (plan) => `${plan.version}:${djb2Hex(plan.section)}`;

/**
 * What a 🚀 Release workflow run says about a release: `published` is true on
 * success, false on a failed conclusion or no run at all, and null while the
 * run is `pending`.
 *
 * @param {{ conclusion?: string, id: number, status: string } | undefined} run
 *   Newest run for the release commit.
 * @returns {{ published: boolean | null, pending: boolean, detail: string }}
 *   Outcome.
 */
export const releaseRunOutcome = (run) => {
  if (run === undefined) {
    return {
      detail: 'no 🚀 Release run found for the release commit',
      pending: false,
      published: false,
    };
  }
  if (run.status !== 'completed') {
    return { detail: `🚀 Release run ${run.id} is ${run.status}`, pending: true, published: null };
  }
  if (run.conclusion === 'success') {
    return { detail: `🚀 Release run ${run.id} succeeded`, pending: false, published: true };
  }
  return {
    detail: `🚀 Release run ${run.id} concluded ${run.conclusion}`,
    pending: false,
    published: false,
  };
};

/**
 * The line reporting a release that is merged but not tagged.
 *
 * @param {string} version Merged version.
 * @param {{ published: boolean | null, pending: boolean }} outcome Outcome of
 *   its publish run.
 * @returns {string} Notice.
 */
export const incompleteNotice = (version, { pending, published }) => {
  if (pending) {
    return `release ${version} is still publishing — nothing is proposed until it finishes.`;
  }
  if (published === false) {
    return `⚠️ release ${version} was merged but never published — re-run the 🚀 Release workflow.`;
  }
  if (published === true) {
    return `release ${version} was published but its v${version} tag is not visible to this run.`;
  }
  return `⚠️ release ${version} has no v${version} tag and its publish state could not be checked.`;
};

/**
 * An open release pull request the orchestrator tracks.
 *
 * @typedef {object} OpenPR
 * @property {boolean} botOwned Whether the bot created the PR's branch and commit.
 * @property {string} contentKey Content key the bot embedded in the PR body
 *   (empty for a human-made PR, which carries no bot marker).
 * @property {number} number PR number.
 * @property {string} version Version the PR proposes, e.g. `'5.0.3'`.
 */

/**
 * Everything the decision needs about the repository and its open PR.
 *
 * @typedef {object} State
 * @property {string | null} baseVersion Version in package.json on the base
 *   branch, or null when the repo has never released.
 * @property {string} changelog Current CHANGELOG.md text.
 * @property {Commit[]} commits Post-barrier commits, oldest → newest.
 * @property {string} date Release date, e.g. `'2027-01-01'`.
 * @property {string | null} latestTagVersion Version of the newest `v*` tag,
 *   or null when no tag exists.
 * @property {OpenPR | null} openPR The open release PR, or null.
 * @property {string} repo GitHub owner/name slug, e.g. `'echecsjs/pgn'`.
 */

/**
 * The next thing the orchestrator should do — one of eight variants:
 *
 * - `{ type: 'noop' }` — nothing to do (post-merge window, or the open
 *   bot-owned PR already carries exactly this content).
 * - `{ type: 'unreleased' }` — the repo never released; maintain the
 *   `[Unreleased]` section instead of a versioned PR.
 * - `{ type: 'incomplete', version }` — a release commit landed but its tag
 *   is missing or behind; retry publishing `version`.
 * - `{ type: 'open', plan, contentKey }` — open a fresh release PR.
 * - `{ type: 'update', number, plan, contentKey }` — update the bot-owned PR
 *   in place (same version, changed content).
 * - `{ type: 'reopen', closeNumber, plan, contentKey }` — close the bot-owned
 *   PR and open a fresh one (the plan's version moved).
 * - `{ type: 'close-stale', number, reason }` — close a bot-owned PR whose
 *   release has no pending basis.
 * - `{ type: 'defer', number, newCommits }` — a human owns the open PR; the
 *   orchestrator comments listing `newCommits` instead of force-updating.
 *
 * @typedef {{ type: 'noop' }
 *   | { type: 'unreleased' }
 *   | { type: 'incomplete', version: string }
 *   | { type: 'open', plan: Plan, contentKey: string }
 *   | { type: 'update', number: number, plan: Plan, contentKey: string }
 *   | { type: 'reopen', closeNumber: number, plan: Plan, contentKey: string }
 *   | { type: 'close-stale', number: number, reason: string }
 *   | { type: 'defer', number: number, newCommits: Commit[] }
 * } Action
 */

/** Comment the orchestrator posts when closing a stale bot-owned PR. */
const CLOSE_STALE_REASON = 'no release-worthy commits are pending';

/**
 * Decide the next action for the release bot from the repository state. A
 * pure function composing `planRelease` with the tag and PR state; the
 * decision table, in evaluation order:
 *
 * 1. `baseVersion` null → `unreleased` (the repo never released).
 * 2. No release-worthy commits → the post-merge window: `close-stale` for a
 *    bot-owned PR left open, else `noop`.
 * 3. Tag behind the release commit while release-worthy work is pending →
 *    `incomplete` (a publish failed; never guess a PR on top of it).
 * 4. Human-owned open PR → `defer` with the pending release-worthy commits
 *    (never force-update a human's branch), or `noop` when nothing is new.
 * 5. Bot-owned PR whose version differs from the plan → `reopen`.
 * 6. Bot-owned PR, same version: same contentKey → `noop`, else `update`.
 * 7. No open PR → `open`.
 *
 * @param {State} state Repository and PR state.
 * @returns {Action} The action the orchestrator should perform.
 */
export const decideAction = (state) => {
  if (state.baseVersion === null) return { type: 'unreleased' };

  const plan = planRelease({
    baseVersion: state.baseVersion,
    changelog: state.changelog,
    commits: state.commits,
    date: state.date,
    repo: state.repo,
  });

  // Nothing release-worthy pending: the post-merge window. A bot-owned PR
  // still open is stale and gets closed; a human-owned PR is left alone.
  if (plan === null) {
    if (state.openPR !== null && state.openPR.botOwned) {
      return { number: state.openPR.number, reason: CLOSE_STALE_REASON, type: 'close-stale' };
    }
    return { type: 'noop' };
  }

  // The release commit landed but the tag never caught up: a publish failed.
  // Retrying that version always precedes opening or updating any PR.
  if (state.latestTagVersion !== state.baseVersion) {
    return { type: 'incomplete', version: state.baseVersion };
  }

  // A human owns the open PR: never force-update it. The orchestrator
  // comments listing the pending release-worthy commits and waits.
  if (state.openPR !== null && !state.openPR.botOwned) {
    return {
      newCommits: state.commits.filter((pending) => classifyCommit(pending) !== null),
      number: state.openPR.number,
      type: 'defer',
    };
  }

  // The plan's version moved past the bot-owned PR's (e.g. a feat landed
  // after a patch PR was opened): escalate by reopening at the new version.
  const contentKey = contentKeyOf(plan);
  if (state.openPR !== null && state.openPR.version !== plan.version) {
    return { closeNumber: state.openPR.number, contentKey, plan, type: 'reopen' };
  }

  // Bot-owned PR already carrying exactly this content: nothing to do.
  if (state.openPR !== null && state.openPR.contentKey === contentKey) {
    return { type: 'noop' };
  }

  // Bot-owned PR, same version, changed content: update it in place.
  if (state.openPR !== null) {
    return { contentKey, number: state.openPR.number, plan, type: 'update' };
  }

  // No open PR: open one.
  return { contentKey, plan, type: 'open' };
};
