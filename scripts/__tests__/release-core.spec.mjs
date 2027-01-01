import { describe, expect, it } from 'vitest';

import { classifyCommit, findReleaseBarrier, nextVersion, parseLog } from '../release-core.mjs';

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
