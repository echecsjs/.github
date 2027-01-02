import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readRepoState } from '../repo-state.mjs';

let cwd;

const git = (...args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });

const write = (path, text) => writeFileSync(join(cwd, path), text);

const manifest = (version, extra = {}) =>
  `${JSON.stringify({ name: '@echecs/x', version, ...extra }, null, 2)}\n`;

/** Commit everything and move `origin/main` to it. */
const commit = (subject) => {
  git('add', '-A');
  git('commit', '--allow-empty', '-m', subject);
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
};

const subjects = (state) => state.commits.map(({ subject }) => subject);

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'release-state-'));
  git('init', '-b', 'main');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.com');
});

afterEach(() => rmSync(cwd, { force: true, recursive: true }));

describe('readRepoState', () => {
  const releaseThenBreaking = () => {
    write('package.json', manifest('3.1.3'));
    write('CHANGELOG.md', '# Changelog\n');
    commit('release: @echecs/x@3.1.3 (#44)');
    git('tag', 'v3.1.3');
    write('package.json', manifest('4.0.0'));
    commit('feat!: adapt to v3 types (#55)');
    git('tag', 'v4.0.0');
  };

  it('a release made by a feat!: commit is the barrier', () => {
    releaseThenBreaking();
    write('package.json', manifest('4.0.0', { devDependencies: { a: '1' } }));
    commit('chore(deps): bump a');
    commit('fix: pending');

    const state = readRepoState({ cwd });

    expect(state.baseVersion).toBe('4.0.0');
    expect(state.latestTagVersion).toBe('4.0.0');
    expect(subjects(state)).toEqual(['chore(deps): bump a', 'fix: pending']);
    expect(state.baseSha).toBe(git('rev-parse', 'HEAD~2').trim());
  });

  it('a nested "version" change is not a release', () => {
    releaseThenBreaking();
    write('package.json', manifest('4.0.0', { volta: { version: '1' } }));
    commit('chore: pin');

    expect(subjects(readRepoState({ cwd }))).toEqual(['chore: pin']);
  });

  it('reads package.json and CHANGELOG.md from origin/main, untrimmed', () => {
    releaseThenBreaking();
    write('package.json', manifest('9.9.9'));
    write('CHANGELOG.md', 'local edit\n');

    const state = readRepoState({ cwd });

    expect(state.manifest).toBe(manifest('4.0.0'));
    expect(state.changelog).toBe('# Changelog\n');
    expect(state.packageName).toBe('@echecs/x');
  });

  it('a repository with no tag and no release commit is unreleased', () => {
    write('package.json', manifest('0.1.0'));
    commit('feat: initial');

    const state = readRepoState({ cwd });

    expect(state.baseVersion).toBeNull();
    expect(state.changelog).toBe('');
  });
});
