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

/** Hand-written unreleased section heading, e.g. `## [Unreleased]`. */
const UNRELEASED_HEADING_PATTERN = /^## \[unreleased\]\s*$/i;

/** Keep a Changelog link-reference definition, e.g. `[5.0.2]: https://…`. */
const LINK_REF_PATTERN = /^\[([^\]]+)]:\s*(\S+)\s*$/;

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
  const text = commit.subject.slice(match[0].length);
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
 *   Section entries in output order. `unreleased` entries are hand-written
 *   `[Unreleased]` entries consumed verbatim; `generated` entries derive from
 *   commit subjects.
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
    const sectionName = entry.level === 'major' ? 'Changed' : TYPE_TO_SECTION[entry.match[1]];
    const texts = generated.get(sectionName) ?? [];
    texts.push(entryTextFor(entry.commit, entry.level, entry.match));
    generated.set(sectionName, texts);
  }

  const hadTrailingNewline = changelog.endsWith('\n');
  const lines = (hadTrailingNewline ? changelog.slice(0, -1) : changelog).split('\n');

  let footerStart = lines.length;
  while (footerStart > 0 && LINK_REF_PATTERN.test(lines[footerStart - 1])) footerStart -= 1;
  const footerRefs = lines
    .slice(footerStart)
    .map((line) => ({ line, ref: LINK_REF_PATTERN.exec(line) }));

  const headingIndex = lines.findIndex((line) => line.startsWith('## '));
  const isUnreleased = headingIndex !== -1 && UNRELEASED_HEADING_PATTERN.test(lines[headingIndex]);

  let sectionEnd = footerStart;
  if (isUnreleased) {
    for (let index = headingIndex + 1; index < footerStart; index += 1) {
      if (lines[index].startsWith('## ')) {
        sectionEnd = index;
        break;
      }
    }
  }

  // Generated entries nobody hand-wrote yet, grouped by section.
  const blocks = isUnreleased ? coverageBlocks(lines.slice(headingIndex + 1, sectionEnd)) : [];
  const kept = new Map();
  for (const [name, texts] of generated) {
    const uncovered = texts.filter((text) => !isCovered(text, blocks));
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
        insertions.set(at, [...(insertions.get(at) ?? []), ...entryLines]);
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
    const orderedNames = [
      ...SECTION_ORDER.filter((name) => merged.has(name)),
      ...[...merged.keys()].filter((name) => !SECTION_ORDER.includes(name)),
    ];
    sectionLines = [];
    for (const name of orderedNames) {
      if (sectionLines.length > 0) sectionLines.push('');
      sectionLines.push(`### ${name}`, '', ...merged.get(name).map(({ text }) => `- ${text}`));
    }
    generatedEntries = orderedNames.flatMap((name) => merged.get(name));
  }
  const section = sectionLines.join('\n');

  const insertAt = headingIndex === -1 ? footerStart : headingIndex;
  const block = [`## [${version}] - ${date}`, '', ...section.split('\n'), ''];
  const head = lines.slice(0, insertAt);
  if (head.length > 0 && head[head.length - 1] !== '') block.unshift('');
  // The Unreleased section is consumed (replaced by the new section); without
  // one, the old content from the first heading onward is kept verbatim.
  const tailStart = headingIndex === -1 ? insertAt : isUnreleased ? sectionEnd : headingIndex;
  const body = [...head, ...block, ...lines.slice(tailStart, footerStart)];
  if (body.length > 0 && body[body.length - 1] !== '') body.push('');

  const comparePrefix = `https://github.com/${repo}/compare/`;
  const footer = [
    `[unreleased]: ${comparePrefix}v${version}...HEAD`,
    `[${version}]: ${comparePrefix}v${baseVersion}...v${version}`,
    ...footerRefs.filter(({ ref }) => ref[1] !== 'unreleased').map(({ line }) => line),
  ];

  return {
    changelogOut: [...body, ...footer].join('\n') + (hadTrailingNewline ? '\n' : ''),
    entries: generatedEntries,
    level,
    section,
    version,
  };
};
