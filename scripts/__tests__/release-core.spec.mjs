import { describe, expect, it } from 'vitest';

import {
  classifyCommit,
  contentKeyOf,
  decideAction,
  findReleaseBarrier,
  incompleteNotice,
  nextVersion,
  parseLog,
  planRelease,
  releaseRunOutcome,
  releaseVersionOf,
} from '../release-core.mjs';

/** Build a `Commit` with a placeholder SHA; only `subject`/`body` matter here. */
const commit = (subject, body = '') => ({ body, sha: 'test-sha', subject });

/** A plausible 40-char git SHA built from a single character. */
const sha = (char) => char.repeat(40);

describe('classifyCommit', () => {
  it("'fix: …' → 'patch'", () => {
    expect(classifyCommit(commit('fix: correct Buchholz tie-break'))).toBe('patch');
  });

  it("'feat: …' → 'minor'", () => {
    expect(classifyCommit(commit('feat: add Koya tie-break'))).toBe('minor');
  });

  it("'feat(core): …' → 'minor'", () => {
    expect(classifyCommit(commit('feat(core): accept scoped options'))).toBe('minor');
  });

  it("'feat!:' → 'major'", () => {
    expect(classifyCommit(commit('feat!: drop Node 20 support'))).toBe('major');
  });

  it("'feat(core)!: …' → 'major'", () => {
    expect(classifyCommit(commit('feat(core)!: change Result shape'))).toBe('major');
  });

  it("body 'BREAKING CHANGE: …' with 'feat:' subject → 'major'", () => {
    expect(
      classifyCommit(
        commit('feat: rework parse result', 'BREAKING CHANGE: parse() now returns [] on failure'),
      ),
    ).toBe('major');
  });

  it("body 'BREAKING-CHANGE: …' → 'major'", () => {
    expect(classifyCommit(commit('fix: rework', 'BREAKING-CHANGE: new shape'))).toBe('major');
  });

  it("'fix!:' → 'major'", () => {
    expect(classifyCommit(commit('fix!: reject empty input'))).toBe('major');
  });

  it("non-feat subject with a breaking body → 'major'", () => {
    expect(classifyCommit(commit('chore: drop Node 20', 'BREAKING CHANGE: Node 22 only'))).toBe(
      'major',
    );
  });

  it("'perf: …' → 'patch'", () => {
    expect(classifyCommit(commit('perf: memoize pairing table'))).toBe('patch');
  });

  it("'refactor: …' → 'patch'", () => {
    expect(classifyCommit(commit('refactor: extract kFactor helper'))).toBe('patch');
  });

  it("'chore: …' → null", () => {
    expect(classifyCommit(commit('chore: tidy eslint config'))).toBeNull();
  });

  it("'chore(deps): …' → null", () => {
    expect(classifyCommit(commit('chore(deps): bump vitest to ^5.0.1'))).toBeNull();
  });

  it("'docs: …' → null", () => {
    expect(classifyCommit(commit('docs: fix README example'))).toBeNull();
  });

  it("'release: …' → null", () => {
    expect(classifyCommit(commit('release: @echecs/pgn@5.0.2 (#835)'))).toBeNull();
  });

  it("'revert: …' → null", () => {
    expect(classifyCommit(commit('revert: "feat: add Koya tie-break"'))).toBeNull();
  });
});

describe('nextVersion', () => {
  it("('5.0.2','major') → '6.0.0'", () => {
    expect(nextVersion('5.0.2', 'major')).toBe('6.0.0');
  });

  it("('5.0.2','minor') → '5.1.0'", () => {
    expect(nextVersion('5.0.2', 'minor')).toBe('5.1.0');
  });

  it("('5.0.2','patch') → '5.0.3'", () => {
    expect(nextVersion('5.0.2', 'patch')).toBe('5.0.3');
  });

  it("('0.2.1','minor') → '0.3.0'", () => {
    expect(nextVersion('0.2.1', 'minor')).toBe('0.3.0');
  });

  it('throws RangeError on an unknown level', () => {
    expect(() => nextVersion('5.0.2', 'huge')).toThrow(RangeError);
    expect(() => nextVersion('5.0.2')).toThrow(RangeError);
  });

  it.each(['5.0', '5.0.2.1', 'v5.0.2', '5.0.2-beta.1', '5.x.2', ''])(
    'throws RangeError on base %j',
    (base) => {
      expect(() => nextVersion(base, 'patch')).toThrow(RangeError);
    },
  );
});

describe('parseLog', () => {
  it('parses fields and returns records oldest → newest', () => {
    // Mirrors `git log --format='%H%x09%s%x1f%b%x1e'` output: SHA, TAB, subject,
    // \x1f, body (may span lines), \x1e — emitted newest → oldest.
    const gitLog = [
      `${sha('a')}\tfeat: newest\x1f\x1e`,
      `${sha('b')}\tfix: middle\x1fDetailed explanation\nspanning two lines.\x1e`,
      `${sha('c')}\tchore: oldest\x1f\x1e`,
    ].join('\n');

    expect(parseLog(`${gitLog}\n`)).toEqual([
      { body: '', sha: sha('c'), subject: 'chore: oldest' },
      { body: 'Detailed explanation\nspanning two lines.', sha: sha('b'), subject: 'fix: middle' },
      { body: '', sha: sha('a'), subject: 'feat: newest' },
    ]);
  });

  it('returns no commits for empty output', () => {
    expect(parseLog('')).toEqual([]);
  });

  it('strips the newline git leaves at the end of a body', () => {
    expect(parseLog(`${sha('a')}\tfix: x\x1fBody line.\n\x1e\n`)).toEqual([
      { body: 'Body line.', sha: sha('a'), subject: 'fix: x' },
    ]);
  });
});

describe('findReleaseBarrier', () => {
  it('returns the index of the release commit ending the array', () => {
    const commits = [
      commit('feat: add Koya tie-break'),
      commit('fix: correct Buchholz tie-break'),
      commit('release: @echecs/pgn@5.0.2 (#835)'),
    ];

    expect(findReleaseBarrier(commits)).toEqual({ index: 2 });
  });

  it('returns null when no commit is a release', () => {
    const commits = [commit('feat: add Koya tie-break'), commit('fix: correct Buchholz')];

    expect(findReleaseBarrier(commits)).toBeNull();
  });

  it('picks the newest of two release commits', () => {
    const commits = [
      commit('release: @echecs/pgn@5.0.1 (#830)'),
      commit('feat: add Koya tie-break'),
      commit('release: @echecs/pgn@5.0.2 (#835)'),
    ];

    expect(findReleaseBarrier(commits)).toEqual({ index: 2 });
  });
});

describe('planRelease', () => {
  it('fixture A — pgn shape: inserts the section and rewrites the footer', () => {
    const changelog = [
      '# Changelog',
      '',
      'All notable changes to this project will be documented in this file.',
      '',
      'The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),',
      'and this project adheres to',
      '[Semantic Versioning](https://semver.org/spec/v2.0.0.html).',
      '',
      '## [5.0.2] - 2026-12-31',
      '',
      '### Fixed',
      '',
      '- `stringify()` no longer drops leading zeros in `[%clk]` fractional seconds.',
      '',
      '## [5.0.1] - 2026-12-30',
      '',
      '### Fixed',
      '',
      '- `parse()` no longer drops comments that follow a move.',
      '',
      '[unreleased]: https://github.com/echecsjs/pgn/compare/v5.0.2...HEAD',
      '[5.0.2]: https://github.com/echecsjs/pgn/compare/v5.0.1...v5.0.2',
      '[5.0.1]: https://github.com/echecsjs/pgn/compare/v5.0.0...v5.0.1',
    ].join('\n');

    const plan = planRelease({
      baseVersion: '5.0.2',
      changelog,
      commits: [
        commit('fix: tolerate trailing whitespace in [%clk] comment commands (#834)'),
        commit('fix: recognize eval annotations with whitespace before the closing bracket'),
      ],
      date: '2027-01-01',
      repo: 'echecsjs/pgn',
    });

    expect(plan.version).toBe('5.0.3');
    expect(plan.level).toBe('patch');
    expect(plan.section).toBe(
      [
        '### Fixed',
        '',
        '- tolerate trailing whitespace in [%clk] comment commands (#834)',
        '- recognize eval annotations with whitespace before the closing bracket',
      ].join('\n'),
    );
    expect(plan.entries).toEqual([
      { kind: 'generated', text: 'tolerate trailing whitespace in [%clk] comment commands (#834)' },
      {
        kind: 'generated',
        text: 'recognize eval annotations with whitespace before the closing bracket',
      },
    ]);
    expect(plan.changelogOut).toBe(
      [
        '# Changelog',
        '',
        'All notable changes to this project will be documented in this file.',
        '',
        'The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),',
        'and this project adheres to',
        '[Semantic Versioning](https://semver.org/spec/v2.0.0.html).',
        '',
        '## [5.0.3] - 2027-01-01',
        '',
        '### Fixed',
        '',
        '- tolerate trailing whitespace in [%clk] comment commands (#834)',
        '- recognize eval annotations with whitespace before the closing bracket',
        '',
        '## [5.0.2] - 2026-12-31',
        '',
        '### Fixed',
        '',
        '- `stringify()` no longer drops leading zeros in `[%clk]` fractional seconds.',
        '',
        '## [5.0.1] - 2026-12-30',
        '',
        '### Fixed',
        '',
        '- `parse()` no longer drops comments that follow a move.',
        '',
        '[unreleased]: https://github.com/echecsjs/pgn/compare/v5.0.3...HEAD',
        '[5.0.3]: https://github.com/echecsjs/pgn/compare/v5.0.2...v5.0.3',
        '[5.0.2]: https://github.com/echecsjs/pgn/compare/v5.0.1...v5.0.2',
        '[5.0.1]: https://github.com/echecsjs/pgn/compare/v5.0.0...v5.0.1',
      ].join('\n'),
    );
  });

  it('fixture B — Unreleased merge: consumes the section, appends uncovered entries', () => {
    const changelog = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '### Fixed',
      '',
      '- recognized clock annotations with whitespace before the closing bracket,',
      '  including line breaks in wrapped comments.',
      '',
      '## [5.0.2] - 2026-12-31',
      '',
      '### Fixed',
      '',
      '- `stringify()` no longer drops leading zeros in `[%clk]` fractional seconds.',
      '',
      '[unreleased]: https://github.com/echecsjs/pgn/compare/v5.0.2...HEAD',
      '[5.0.2]: https://github.com/echecsjs/pgn/compare/v5.0.1...v5.0.2',
    ].join('\n');

    const plan = planRelease({
      baseVersion: '5.0.2',
      changelog,
      commits: [
        commit('fix: recognized clock annotations with whitespace before the closing bracket (#834)'),
        commit('fix: recognize eval annotations with whitespace before the closing bracket (#836)'),
      ],
      date: '2027-01-01',
      repo: 'echecsjs/pgn',
    });

    expect(plan.version).toBe('5.0.3');
    expect(plan.level).toBe('patch');
    expect(plan.section).toBe(
      [
        '### Fixed',
        '',
        '- recognized clock annotations with whitespace before the closing bracket,',
        '  including line breaks in wrapped comments.',
        '- recognize eval annotations with whitespace before the closing bracket (#836)',
      ].join('\n'),
    );
    expect(plan.entries).toEqual([
      {
        kind: 'unreleased',
        text: 'recognized clock annotations with whitespace before the closing bracket,\n  including line breaks in wrapped comments.',
      },
      {
        kind: 'generated',
        text: 'recognize eval annotations with whitespace before the closing bracket (#836)',
      },
    ]);
    expect(plan.changelogOut).toBe(
      [
        '# Changelog',
        '',
        '## [5.0.3] - 2027-01-01',
        '',
        '### Fixed',
        '',
        '- recognized clock annotations with whitespace before the closing bracket,',
        '  including line breaks in wrapped comments.',
        '- recognize eval annotations with whitespace before the closing bracket (#836)',
        '',
        '## [5.0.2] - 2026-12-31',
        '',
        '### Fixed',
        '',
        '- `stringify()` no longer drops leading zeros in `[%clk]` fractional seconds.',
        '',
        '[unreleased]: https://github.com/echecsjs/pgn/compare/v5.0.3...HEAD',
        '[5.0.3]: https://github.com/echecsjs/pgn/compare/v5.0.2...v5.0.3',
        '[5.0.2]: https://github.com/echecsjs/pgn/compare/v5.0.1...v5.0.2',
      ].join('\n'),
    );
  });

  it('fixture B2 — duplicate subsections, bare bullet, prose preserved', () => {
    const changelog = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '- bare bullet with no subsection',
      '',
      'Some prose line worth keeping.',
      '',
      '### Fixed',
      '',
      '- first hand-written fix',
      '',
      '### Fixed',
      '',
      '- second hand-written fix',
      '',
      '## [5.0.2] - 2026-12-31',
      '',
      '### Fixed',
      '',
      '- `stringify()` no longer drops leading zeros in `[%clk]` fractional seconds.',
      '',
      '[unreleased]: https://github.com/echecsjs/pgn/compare/v5.0.2...HEAD',
      '[5.0.2]: https://github.com/echecsjs/pgn/compare/v5.0.1...v5.0.2',
    ].join('\n');

    const plan = planRelease({
      baseVersion: '5.0.2',
      changelog,
      commits: [commit('fix: generated thing')],
      date: '2027-01-01',
      repo: 'echecsjs/pgn',
    });

    expect(plan.version).toBe('5.0.3');
    expect(plan.level).toBe('patch');
    expect(plan.section).toBe(
      [
        '- bare bullet with no subsection',
        '',
        'Some prose line worth keeping.',
        '',
        '### Fixed',
        '',
        '- first hand-written fix',
        '',
        '### Fixed',
        '',
        '- second hand-written fix',
        '- generated thing',
      ].join('\n'),
    );
    expect(plan.entries).toEqual([
      { kind: 'unreleased', text: 'bare bullet with no subsection' },
      { kind: 'unreleased', text: 'first hand-written fix' },
      { kind: 'unreleased', text: 'second hand-written fix' },
      { kind: 'generated', text: 'generated thing' },
    ]);
    expect(plan.changelogOut).toBe(
      [
        '# Changelog',
        '',
        '## [5.0.3] - 2027-01-01',
        '',
        '- bare bullet with no subsection',
        '',
        'Some prose line worth keeping.',
        '',
        '### Fixed',
        '',
        '- first hand-written fix',
        '',
        '### Fixed',
        '',
        '- second hand-written fix',
        '- generated thing',
        '',
        '## [5.0.2] - 2026-12-31',
        '',
        '### Fixed',
        '',
        '- `stringify()` no longer drops leading zeros in `[%clk]` fractional seconds.',
        '',
        '[unreleased]: https://github.com/echecsjs/pgn/compare/v5.0.3...HEAD',
        '[5.0.3]: https://github.com/echecsjs/pgn/compare/v5.0.2...v5.0.3',
        '[5.0.2]: https://github.com/echecsjs/pgn/compare/v5.0.1...v5.0.2',
      ].join('\n'),
    );
  });

  it('coverage edge — short subject appended, wrapped entry still covers', () => {
    const changelog = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '### Fixed',
      '',
      '- fixed clocks in evals',
      '- recognized clock annotations with whitespace before the closing bracket,',
      '  including line breaks in wrapped comments.',
      '',
      '## [5.0.2] - 2026-12-31',
      '',
      '### Fixed',
      '',
      '- `stringify()` no longer drops leading zeros in `[%clk]` fractional seconds.',
      '',
      '[unreleased]: https://github.com/echecsjs/pgn/compare/v5.0.2...HEAD',
      '[5.0.2]: https://github.com/echecsjs/pgn/compare/v5.0.1...v5.0.2',
    ].join('\n');

    const plan = planRelease({
      baseVersion: '5.0.2',
      changelog,
      commits: [
        commit('fix: evals'),
        commit('fix: recognized clock annotations with whitespace before the closing bracket (#834)'),
      ],
      date: '2027-01-01',
      repo: 'echecsjs/pgn',
    });

    expect(plan.version).toBe('5.0.3');
    expect(plan.level).toBe('patch');
    expect(plan.section).toBe(
      [
        '### Fixed',
        '',
        '- fixed clocks in evals',
        '- recognized clock annotations with whitespace before the closing bracket,',
        '  including line breaks in wrapped comments.',
        '- evals',
      ].join('\n'),
    );
    expect(plan.entries).toEqual([
      { kind: 'unreleased', text: 'fixed clocks in evals' },
      {
        kind: 'unreleased',
        text: 'recognized clock annotations with whitespace before the closing bracket,\n  including line breaks in wrapped comments.',
      },
      { kind: 'generated', text: 'evals' },
    ]);
    expect(plan.changelogOut).toBe(
      [
        '# Changelog',
        '',
        '## [5.0.3] - 2027-01-01',
        '',
        '### Fixed',
        '',
        '- fixed clocks in evals',
        '- recognized clock annotations with whitespace before the closing bracket,',
        '  including line breaks in wrapped comments.',
        '- evals',
        '',
        '## [5.0.2] - 2026-12-31',
        '',
        '### Fixed',
        '',
        '- `stringify()` no longer drops leading zeros in `[%clk]` fractional seconds.',
        '',
        '[unreleased]: https://github.com/echecsjs/pgn/compare/v5.0.3...HEAD',
        '[5.0.3]: https://github.com/echecsjs/pgn/compare/v5.0.2...v5.0.3',
        '[5.0.2]: https://github.com/echecsjs/pgn/compare/v5.0.1...v5.0.2',
      ].join('\n'),
    );
  });

  it('fixture C — no footer: synthesizes the link-ref block', () => {
    const changelog = [
      '# Changelog',
      '',
      '## [5.0.2] - 2026-12-31',
      '',
      '### Fixed',
      '',
      '- `stringify()` no longer drops leading zeros in `[%clk]` fractional seconds.',
    ].join('\n');

    const plan = planRelease({
      baseVersion: '5.0.2',
      changelog,
      commits: [commit('fix: tolerate trailing whitespace in [%clk] comment commands')],
      date: '2027-01-01',
      repo: 'echecsjs/buchholz',
    });

    expect(plan.version).toBe('5.0.3');
    expect(plan.level).toBe('patch');
    // No compare link exists in the input, so the synthesized footer composes
    // its URLs from the `repo` slug.
    expect(plan.changelogOut).toBe(
      [
        '# Changelog',
        '',
        '## [5.0.3] - 2027-01-01',
        '',
        '### Fixed',
        '',
        '- tolerate trailing whitespace in [%clk] comment commands',
        '',
        '## [5.0.2] - 2026-12-31',
        '',
        '### Fixed',
        '',
        '- `stringify()` no longer drops leading zeros in `[%clk]` fractional seconds.',
        '',
        '[unreleased]: https://github.com/echecsjs/buchholz/compare/v5.0.3...HEAD',
        '[5.0.3]: https://github.com/echecsjs/buchholz/compare/v5.0.2...v5.0.3',
      ].join('\n'),
    );
  });

  it('returns null when only non-release commits are pending', () => {
    const plan = planRelease({
      baseVersion: '5.0.2',
      changelog: '# Changelog\n',
      commits: [commit('chore: tidy eslint config'), commit('docs: fix README example')],
      date: '2027-01-01',
      repo: 'echecsjs/pgn',
    });

    expect(plan).toBeNull();
  });
});

/** `planRelease` at 5.0.2 over the given changelog lines and commits. */
const planFor = (lines, commits) =>
  planRelease({
    baseVersion: '5.0.2',
    changelog: lines.join('\n'),
    commits,
    date: '2027-01-01',
    repo: 'echecsjs/pgn',
  });

describe('planRelease sections', () => {
  it.each([
    ['feat: add thing', 'Added', '- add thing'],
    ['fix: mend thing', 'Fixed', '- mend thing'],
    ['perf: speed thing', 'Performance', '- speed thing'],
    ['refactor: move thing', 'Changed', '- move thing'],
    ['feat!: break thing', 'Changed', '- **BREAKING:** break thing'],
    ['chore!: break chore', 'Changed', '- **BREAKING:** break chore'],
  ])('%j → ### %s', (subject, name, entry) => {
    expect(planFor(['# Changelog', ''], [commit(subject)]).section).toBe(
      `### ${name}\n\n${entry}`,
    );
  });

  it('orders multiple sections Added, Changed, Performance, Fixed', () => {
    const plan = planFor(
      ['# Changelog', ''],
      [commit('fix: f'), commit('perf: p'), commit('refactor: c'), commit('feat: a')],
    );
    expect(plan.section).toBe(
      [
        '### Added',
        '',
        '- a',
        '',
        '### Changed',
        '',
        '- c',
        '',
        '### Performance',
        '',
        '- p',
        '',
        '### Fixed',
        '',
        '- f',
      ].join('\n'),
    );
  });

  it('trims the entry text after the type prefix', () => {
    const plan = planFor(['# Changelog', ''], [commit('fix:   spaced out  ')]);
    expect(plan.section).toBe('### Fixed\n\n- spaced out');
  });

  it('keeps exactly one trailing newline when the changelog ends in one', () => {
    const plan = planFor(
      ['# Changelog', '', '## [5.0.2] - 2026-12-31', ''],
      [commit('fix: mend thing')],
    );
    expect(plan.changelogOut.endsWith('...v5.0.3\n')).toBe(true);
    expect(plan.changelogOut.endsWith('\n\n')).toBe(false);
  });

  it('matches footer link refs case-insensitively', () => {
    const plan = planFor(
      [
        '# Changelog',
        '',
        '## [5.0.2] - 2026-12-31',
        '',
        '[Unreleased]: https://github.com/echecsjs/pgn/compare/v5.0.2...HEAD',
      ],
      [commit('fix: mend thing')],
    );
    expect(plan.changelogOut.match(/^\[unreleased]:.*$/gim)).toEqual([
      '[unreleased]: https://github.com/echecsjs/pgn/compare/v5.0.3...HEAD',
    ]);
  });

  it('appends a new subsection when Unreleased has no matching one', () => {
    const plan = planFor(
      ['## [Unreleased]', '', '### Added', '', '- hand-written addition'],
      [commit('fix: mend thing')],
    );
    expect(plan.section).toBe(
      '### Added\n\n- hand-written addition\n\n### Fixed\n\n- mend thing',
    );
  });

  it('adds new Unreleased subsections in section order', () => {
    const plan = planFor(
      ['## [Unreleased]', '', 'Some prose.'],
      [commit('fix: f'), commit('perf: p'), commit('feat: a')],
    );
    expect(plan.section).toBe(
      'Some prose.\n\n### Added\n\n- a\n\n### Performance\n\n- p\n\n### Fixed\n\n- f',
    );
  });

  it.each([
    ['at the end of the body', ['### Fixed'], '### Fixed\n\n- mend thing'],
    [
      'before a spaced heading',
      ['### Fixed', '', '### Added', '', '- a'],
      '### Fixed\n\n- mend thing\n\n### Added\n\n- a',
    ],
    [
      'before an adjacent heading',
      ['### Fixed', '### Added', '', '- a'],
      '### Fixed\n\n- mend thing\n\n### Added\n\n- a',
    ],
  ])('spaces an entry under an empty heading %s', (_, body, section) => {
    const plan = planFor(['## [Unreleased]', '', ...body], [commit('fix: mend thing')]);
    expect(plan.section).toBe(section);
  });

  it('treats a subject that only matches across a wrapped line as covered', () => {
    const plan = planFor(
      ['## [Unreleased]', '', '### Fixed', '', '- recognize clock', '  annotations in comments'],
      [commit('fix: recognize clock annotations in comments')],
    );
    expect(plan.section).toBe('### Fixed\n\n- recognize clock\n  annotations in comments');
  });
});

/** Real-shaped CHANGELOG.md for the decideAction fixtures (pgn at 5.0.2). */
const CHANGELOG = [
  '# Changelog',
  '',
  '## [5.0.2] - 2026-12-31',
  '',
  '### Fixed',
  '',
  '- `stringify()` no longer drops leading zeros in `[%clk]` fractional seconds.',
  '',
  '[unreleased]: https://github.com/echecsjs/pgn/compare/v5.0.2...HEAD',
  '[5.0.2]: https://github.com/echecsjs/pgn/compare/v5.0.1...v5.0.2',
].join('\n');

/**
 * A `State` fixture: defaults describe a healthy repo at 5.0.2 with one
 * pending fix and no open PR; overrides replace top-level fields.
 */
const state = (overrides = {}) => ({
  baseVersion: '5.0.2',
  changelog: CHANGELOG,
  commits: [commit('fix: pending fix')],
  date: '2027-01-01',
  latestTagVersion: '5.0.2',
  openPR: null,
  repo: 'echecsjs/pgn',
  ...overrides,
});

/** The plan `decideAction` derives for these inputs (the real `planRelease`). */
const planOf = (input) =>
  planRelease({
    baseVersion: input.baseVersion,
    changelog: input.changelog,
    commits: input.commits,
    date: input.date,
    repo: input.repo,
  });

/** An open PR a human created and owns; a human PR carries no bot marker. */
const humanPR = { botOwned: false, contentKey: '', number: 835, version: '5.0.3' };

describe('decideAction', () => {
  it("baseVersion null → 'unreleased'", () => {
    expect(decideAction(state({ baseVersion: null }))).toEqual({ type: 'unreleased' });
  });

  it('post-merge window: nothing after the barrier → noop', () => {
    // The release commit just merged: base and tag agree, nothing pending.
    expect(decideAction(state({ commits: [] }))).toEqual({ type: 'noop' });
  });

  it('no release-worthy commits, open bot-owned PR → close-stale', () => {
    // The 5.0.3 PR just shipped (that is why nothing is pending); the bot
    // failed to close it post-merge, so the next run closes it as stale.
    const input = state({
      commits: [],
      openPR: { botOwned: true, contentKey: '5.0.3:merged', number: 835, version: '5.0.3' },
    });
    expect(decideAction(input)).toEqual({
      number: 835,
      reason: 'no release-worthy commits are pending',
      type: 'close-stale',
    });
  });

  it('same tag mismatch, no release-worthy commits → noop', () => {
    expect(decideAction(state({ commits: [], latestTagVersion: '5.0.1' }))).toEqual({
      type: 'noop',
    });
  });

  it('incomplete release: tag behind base with release-worthy commits → incomplete, not a guessed PR', () => {
    // The 5.0.2 release commit landed but its tag never caught up (failed
    // publish) and new fixes are pending: retry 5.0.2, never guess a PR.
    const input = state({ latestTagVersion: '5.0.1' });
    expect(decideAction(input)).toEqual({ type: 'incomplete', version: '5.0.2' });
  });

  it('tag mismatch with an open bot-owned PR → incomplete', () => {
    const input = state({
      latestTagVersion: '5.0.1',
      openPR: { botOwned: true, contentKey: '5.0.3:older', number: 835, version: '5.0.3' },
    });
    expect(decideAction(input)).toEqual({ type: 'incomplete', version: '5.0.2' });
  });

  it('human-owned PR proposing a different version → defer', () => {
    const input = state({ openPR: { ...humanPR, version: '6.0.0' } });
    expect(decideAction(input)).toEqual({
      newCommits: [commit('fix: pending fix')],
      number: 835,
      type: 'defer',
    });
  });

  it('no open PR, plan exists → open with contentKeyOf(plan)', () => {
    const input = state({});
    const plan = planOf(input);
    expect(decideAction(input)).toEqual({
      contentKey: contentKeyOf(plan),
      plan,
      type: 'open',
    });
  });

  it('bot-owned PR, same version, same contentKey → noop', () => {
    const plan = planOf(state({}));
    const input = state({
      openPR: { botOwned: true, contentKey: contentKeyOf(plan), number: 835, version: plan.version },
    });
    expect(decideAction(input)).toEqual({ type: 'noop' });
  });

  it('bot-owned PR, same version, different contentKey → update', () => {
    const plan = planOf(state({}));
    const input = state({
      openPR: {
        botOwned: true,
        contentKey: `${plan.version}:stale`,
        number: 835,
        version: plan.version,
      },
    });
    expect(decideAction(input)).toEqual({
      contentKey: contentKeyOf(plan),
      number: 835,
      plan,
      type: 'update',
    });
  });

  it('bot-owned PR, plan version differs → reopen', () => {
    // A feat landed after the patch PR was opened: escalate to a fresh 5.1.0.
    const input = state({
      commits: [commit('feat: add Koya tie-break')],
      openPR: { botOwned: true, contentKey: '5.0.3:older', number: 835, version: '5.0.3' },
    });
    const plan = planOf(input);
    expect(plan.version).toBe('5.1.0');
    expect(decideAction(input)).toEqual({
      closeNumber: 835,
      contentKey: contentKeyOf(plan),
      plan,
      type: 'reopen',
    });
  });

  it('human-owned branch with new commits → defer with comment', () => {
    // The orchestrator turns `defer` into a comment listing `newCommits`; a
    // human's PR is never force-updated. Non-release commits are not listed.
    const input = state({
      commits: [commit('chore: tidy eslint config'), commit('fix: pending fix')],
      openPR: humanPR,
    });
    expect(decideAction(input)).toEqual({
      newCommits: [commit('fix: pending fix')],
      number: 835,
      type: 'defer',
    });
  });

  it('human-owned PR, nothing new → noop', () => {
    expect(decideAction(state({ commits: [], openPR: humanPR }))).toEqual({ type: 'noop' });
  });
});

describe('contentKeyOf', () => {
  it("is `version + ':' + djb2 hex hash of the section`", () => {
    // djb2 (`hash = hash * 33 + c`, folded into 32-bit unsigned space) of
    // '### Fixed\n\n- fix a' is 9a7e42c7 — computed independently of the
    // implementation to pin the algorithm.
    expect(contentKeyOf({ section: '### Fixed\n\n- fix a', version: '5.0.3' })).toBe(
      '5.0.3:9a7e42c7',
    );
  });

  it('same plan → same key; changed section or version → different key', () => {
    const plan = planOf(state({}));
    expect(contentKeyOf(plan)).toBe(contentKeyOf(plan));
    expect(contentKeyOf({ ...plan, section: `${plan.section}\n- one more fix` })).not.toBe(
      contentKeyOf(plan),
    );
    expect(contentKeyOf({ ...plan, version: '5.1.0' })).not.toBe(contentKeyOf(plan));
  });
});

describe('planRelease on prettier-formatted changelogs', () => {
  it.each([
    ['add __tests__ folder', 'add `__tests__` folder'],
    ['lint src/__tests__/index.spec.ts', 'lint `src/__tests__/index.spec.ts`'],
    ['call __init__() first, not __main__.', 'call `__init__()` first, not `__main__`.'],
    ['ignore (__mocks__) here', 'ignore (`__mocks__`) here'],
    ['keep `__tests__` and `a __b__ c` as is', 'keep `__tests__` and `a __b__ c` as is'],
    ['leave snake_case__name alone', 'leave snake_case__name alone'],
  ])('backticks dunder tokens: %j', (subject, entry) => {
    const plan = planFor(['# Changelog', ''], [commit(`fix: ${subject}`)]);
    expect(plan.section).toBe(`### Fixed\n\n- ${entry}`);
  });

  it('reads footer definitions wrapped onto two lines', () => {
    const wrapped = [
      '[unreleased]:',
      '  https://github.com/echecsjs/pgn/compare/v5.0.2...HEAD',
      '[5.0.2]:',
      '  https://github.com/echecsjs/pgn/compare/v5.0.1...v5.0.2',
    ];
    const plan = planFor(
      ['# Changelog', '', '## [5.0.2] - 2026-12-31', '', '- x', '', ...wrapped],
      [commit('fix: mend thing')],
    );
    expect(plan.changelogOut.split('## [5.0.2] - 2026-12-31\n\n- x\n\n')[1]).toBe(
      [
        '[unreleased]: https://github.com/echecsjs/pgn/compare/v5.0.3...HEAD',
        '[5.0.3]: https://github.com/echecsjs/pgn/compare/v5.0.2...v5.0.3',
        ...wrapped.slice(2),
      ].join('\n'),
    );
  });

  it.each([
    ['spaced', ['## [Unreleased]', '']],
    ['adjacent', ['## [Unreleased]']],
  ])('keeps an empty Unreleased heading (%s)', (_, unreleased) => {
    const plan = planFor(
      ['# Changelog', '', ...unreleased, '## [5.0.2] - 2026-12-31', '', '- x', ''],
      [commit('fix: mend thing')],
    );
    expect(plan.changelogOut).toContain(
      '# Changelog\n\n## [Unreleased]\n\n## [5.0.3] - 2027-01-01\n\n### Fixed\n\n- mend thing\n\n## [5.0.2]',
    );
    expect(plan.changelogOut.match(/## \[Unreleased]/g)).toHaveLength(1);
  });

  it('keeps an empty Unreleased heading with no earlier release', () => {
    const plan = planFor(['# Changelog', '', '## [Unreleased]', ''], [commit('fix: mend thing')]);
    expect(plan.changelogOut).toContain('## [Unreleased]\n\n## [5.0.3] - 2027-01-01\n');
  });
});

describe('release barrier', () => {
  const history = [
    commit('release: @echecs/swiss@3.1.3 (#44)'),
    { ...commit('feat!: replace PairOptions (#77)'), sha: 'bumped' },
    commit('fix: pending'),
  ];

  it('takes a newer commit that changes the version over a release: commit', () => {
    expect(findReleaseBarrier(history, ({ sha }) => sha === 'bumped')).toEqual({ index: 1 });
  });

  it('falls back to the newest release: commit', () => {
    expect(findReleaseBarrier(history)).toEqual({ index: 0 });
    expect(findReleaseBarrier([commit('fix: x')])).toBeNull();
  });

  it('parses the version of a release subject', () => {
    expect(releaseVersionOf('release: @echecs/pgn@5.0.2 (#835)')).toBe('5.0.2');
    expect(releaseVersionOf('fix: x')).toBeNull();
  });
});

describe('incomplete release reporting', () => {
  const noticeFor = (run) => incompleteNotice('5.0.2', releaseRunOutcome(run));

  it.each(['queued', 'in_progress', 'waiting'])('%s run → still publishing', (status) => {
    const notice = noticeFor({ id: 1, status });
    expect(notice).toContain('still publishing');
    expect(notice).not.toContain('never published');
  });

  it.each([
    ['no run', undefined],
    ['a failed run', { conclusion: 'failure', id: 1, status: 'completed' }],
  ])('%s → never published', (_, run) => {
    expect(noticeFor(run)).toContain('never published');
  });

  it('a successful run is not reported as never published', () => {
    expect(noticeFor({ conclusion: 'success', id: 1, status: 'completed' })).not.toContain(
      'never published',
    );
  });

  it('an unknown outcome claims neither', () => {
    const notice = incompleteNotice('5.0.2', { pending: false, published: null });
    expect(notice).not.toMatch(/never published|still publishing/);
  });
});
