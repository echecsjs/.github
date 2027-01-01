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

/** Capture of the repo-specific prefix of a compare URL, e.g. `…/pgn/compare/`. */
const COMPARE_PREFIX_PATTERN = /^(.*\/compare\/)/;

/** Compare prefix for changelogs that carry no compare link to derive one from. */
const FALLBACK_COMPARE_PREFIX = 'https://github.com/echecsjs/<repo>/compare/';

/** Trailing pull-request reference on a commit subject, e.g. ` (#834)`. */
const PR_SUFFIX_PATTERN = /\s*\(#\d+\)\s*$/;

/** Subsection heading inside a changelog section, e.g. `### Fixed`. */
const SUBSECTION_PATTERN = /^### (.+?)\s*$/;

/** Conventional-commit type → Keep a Changelog section heading. */
const TYPE_TO_SECTION = { feat: 'Added', fix: 'Fixed', perf: 'Performance', refactor: 'Changed' };

/** Output order of generated `###` headings (org changelog template order). */
const SECTION_ORDER = ['Added', 'Changed', 'Performance', 'Fixed'];

/** Normalize text for the fuzzy duplicate check: lowercase, alphanumeric-only. */
const normalizeText = (text) => text.toLowerCase().replace(/[^a-z0-9]/g, '');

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
 * Parse a `## [Unreleased]` section body: `### Name` subsections whose
 * `- `-bulleted entries may wrap over indented continuation lines.
 *
 * @param {string[]} lines Section body lines, without heading and later `## ` headings.
 * @returns {{ normalized: string, sections: { entryLines: string[][], name: string }[] }}
 *   Subsections in original order, plus the normalized blob of all entry text.
 */
const parseUnreleased = (lines) => {
  const sections = [];
  let current = null;
  let open = null;
  for (const line of lines) {
    const heading = SUBSECTION_PATTERN.exec(line);
    if (heading !== null) {
      current = { entryLines: [], name: heading[1] };
      sections.push(current);
      open = null;
    } else if (current !== null) {
      if (line.startsWith('- ')) {
        open = [line.slice(2)];
        current.entryLines.push(open);
      } else if (open !== null && line.startsWith('  ')) {
        open.push(line);
      }
    }
  }
  return {
    normalized: normalizeText(
      sections.flatMap(({ entryLines }) => entryLines.map((entry) => entry.join(' '))).join(' '),
    ),
    sections,
  };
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
 * Generated entries are appended only when their normalized text is not
 * already covered by an `[Unreleased]` entry. The footer's compare prefix is
 * derived from the first existing `/compare/` link ref; a changelog without
 * any falls back to `https://github.com/echecsjs/<repo>/compare/` (the pure
 * function cannot know the repo name — the placeholder is resolved during the
 * release PR's human polish pass).
 *
 * @param {object} input Input.
 * @param {Commit[]} input.commits Post-barrier commits, oldest → newest.
 * @param {string} input.baseVersion Version of the previous release.
 * @param {string} input.changelog Current CHANGELOG.md text.
 * @param {string} input.date Release date, e.g. `'2027-01-01'`.
 * @returns {Plan | null} The plan, or null when no commit is release-worthy.
 */
export const planRelease = ({ baseVersion, changelog, commits, date }) => {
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
    const section = entry.level === 'major' ? 'Changed' : TYPE_TO_SECTION[entry.match[1]];
    const texts = generated.get(section) ?? [];
    texts.push(entryTextFor(entry.commit, entry.level, entry.match));
    generated.set(section, texts);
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

  const unreleased = isUnreleased
    ? parseUnreleased(lines.slice(headingIndex + 1, sectionEnd))
    : { normalized: '', sections: [] };

  const merged = new Map(
    unreleased.sections.map(({ name, entryLines }) => [
      name,
      entryLines.map((entry) => ({ kind: 'unreleased', text: entry.join('\n') })),
    ]),
  );
  for (const [name, texts] of generated) {
    const target = merged.get(name) ?? [];
    merged.set(name, target);
    for (const text of texts) {
      const normalized = normalizeText(text.replace(PR_SUFFIX_PATTERN, ''));
      if (unreleased.normalized.includes(normalized)) continue;
      target.push({ kind: 'generated', text });
    }
  }
  for (const [name, entries] of merged) {
    if (entries.length === 0) merged.delete(name);
  }

  const orderedNames = [
    ...SECTION_ORDER.filter((name) => merged.has(name)),
    ...[...merged.keys()].filter((name) => !SECTION_ORDER.includes(name)),
  ];
  const section = orderedNames
    .map((name) => [`### ${name}`, '', ...merged.get(name).map(({ text }) => `- ${text}`)].join('\n'))
    .join('\n\n');

  const insertAt = headingIndex === -1 ? footerStart : headingIndex;
  const block = [`## [${version}] - ${date}`, '', ...section.split('\n'), ''];
  const head = lines.slice(0, insertAt);
  if (head.length > 0 && head[head.length - 1] !== '') block.unshift('');
  // The Unreleased section is consumed (replaced by the new section); without
  // one, the old content from the first heading onward is kept verbatim.
  const tailStart = headingIndex === -1 ? insertAt : isUnreleased ? sectionEnd : headingIndex;
  const body = [...head, ...block, ...lines.slice(tailStart, footerStart)];
  if (body.length > 0 && body[body.length - 1] !== '') body.push('');

  let prefix = null;
  for (const { ref } of footerRefs) {
    const match = COMPARE_PREFIX_PATTERN.exec(ref[2]);
    if (match !== null) {
      prefix = match[1];
      break;
    }
  }
  const comparePrefix = prefix ?? FALLBACK_COMPARE_PREFIX;
  const footer = [
    `[unreleased]: ${comparePrefix}v${version}...HEAD`,
    `[${version}]: ${comparePrefix}v${baseVersion}...v${version}`,
    ...footerRefs.filter(({ ref }) => ref[1] !== 'unreleased').map(({ line }) => line),
  ];

  return {
    changelogOut: [...body, ...footer].join('\n') + (hadTrailingNewline ? '\n' : ''),
    entries: orderedNames.flatMap((name) => merged.get(name)),
    level,
    section,
    version,
  };
};
