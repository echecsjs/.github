import { describe, expect, it } from 'vitest';

import { classifyCommit, findReleaseBarrier, nextVersion, parseLog, planRelease } from '../release-core.mjs';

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
});

describe('findReleaseBarrier', () => {
  it('returns version and index of the release commit ending the array', () => {
    const commits = [
      commit('feat: add Koya tie-break'),
      commit('fix: correct Buchholz tie-break'),
      commit('release: @echecs/pgn@5.0.2 (#835)'),
    ];

    expect(findReleaseBarrier(commits)).toEqual({ index: 2, version: '5.0.2' });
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

    expect(findReleaseBarrier(commits)).toEqual({ index: 2, version: '5.0.2' });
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
