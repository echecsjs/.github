import { format } from 'prettier';
import { describe, expect, it } from 'vitest';

import { formatChangelog, PRETTIER_VERSION } from '../changelog-format.mjs';
import { planRelease } from '../release-core.mjs';

describe('formatChangelog', () => {
  it('runs the pinned prettier in cwd without GitHub tokens', () => {
    const calls = [];
    const exec = (command, args, options) => {
      calls.push({ args, command, options });
      return 'formatted\n';
    };

    const out = formatChangelog('# C\n', {
      cwd: '/somewhere',
      env: { GH_TOKEN: 'a', GITHUB_TOKEN: 'b', PATH: '/bin' },
      exec,
    });

    expect(out).toBe('formatted\n');
    expect(PRETTIER_VERSION).toMatch(/^3\.\d+\.\d+$/);
    expect(calls[0].command).toBe('npx');
    expect(calls[0].args).toEqual([
      '--yes',
      `prettier@${PRETTIER_VERSION}`,
      '--stdin-filepath',
      'CHANGELOG.md',
    ]);
    expect(calls[0].options.cwd).toBe('/somewhere');
    expect(calls[0].options.input).toBe('# C\n');
    expect(calls[0].options.env).toEqual({ PATH: '/bin' });
  });

  it('a second release parses on top of the formatted first one', async () => {
    const release = (changelog, baseVersion) =>
      planRelease({
        baseVersion,
        changelog,
        commits: [
          {
            body: '',
            sha: 'a',
            subject: `fix: ${'keep a very long subject that must wrap '.repeat(3)}in __tests__`,
          },
        ],
        date: '2027-01-01',
        repo: 'echecsjs/performance-rating',
      });
    const pretty = (text) => format(text, { parser: 'markdown', proseWrap: 'always' });

    const first = await pretty(release('# Changelog\n', '4.0.0').changelogOut);
    const second = await pretty(release(first, '4.0.1').changelogOut);

    expect(second).toContain('`__tests__`');
    expect(second.match(/^\[unreleased]:/gm)).toHaveLength(1);
    expect(second).toContain('[4.0.1]:');
    expect(second).toContain('[4.0.2]:');
    expect(await pretty(second)).toBe(second);
  });
});
