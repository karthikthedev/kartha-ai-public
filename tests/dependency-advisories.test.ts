import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Package versions with published security advisories must not come back into package-lock.json, for
 * example when a branch with an older lockfile is merged: nothing else runs `npm audit` before a deploy.
 * Each rule is the vulnerable range of the advisories that updating the Netlify development tooling fixed
 * on 10 Dec 2026, so a version outside it (an older major included) never fails here. Advisories with no
 * compatible fix yet (tar, glob, minimatch, readdir-glob, css-what) are left to `npm audit`.
 */
type Rule = {
  name: string;
  /** The first affected version, when the advisories start at one. */
  from?: string;
  /** The first version none of the advisories affect. */
  fixedIn: string;
  advisories: string;
};

const RULES: Rule[] = [
  {
    name: 'cross-spawn',
    from: '7.0.0',
    fixedIn: '7.1.1',
    advisories: 'GHSA-ghv9-86vm-4v8m (critical), GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f',
  },
  {
    name: 'toml',
    fixedIn: '5.0.1',
    advisories: 'GHSA-4qx8-w7c3-pj3p, GHSA-9j65-hcg3-gc64, GHSA-9qmh-m7c6-f92p, GHSA-h895-cgqg-jf52',
  },
  { name: 'node-forge', fixedIn: '1.4.4', advisories: '22 advisories, the last one fixed GHSA-w73w-hhm4-q25p' },
  { name: 'sharp', fixedIn: '0.35.5', advisories: 'GHSA-f88m-g3jw-g9cj, GHSA-rgj7-g3m4-5g8c, GHSA-wq5f-xc86-pv6w' },
  {
    name: 'fast-uri',
    from: '3.0.0',
    fixedIn: '3.1.9',
    advisories: 'GHSA-w74x-v6f9-j3xg, GHSA-xhq7-xmqj-769h, GHSA-wjr9-j795-jxcr, GHSA-333x-w4r6-6crp',
  },
];

/** Orders versions the way semver does for these packages: numbers first, then a pre-release before its release. */
function compareVersions(a: string, b: string): number {
  const parse = (version: string) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version);
    if (!match) throw new Error(`Unreadable version: ${version}`);
    return { numbers: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    if (x.numbers[i] !== y.numbers[i]) return x.numbers[i]! - y.numbers[i]!;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  return x.pre < y.pre ? -1 : 1;
}

function affected(rule: Rule, version: string): boolean {
  return (rule.from === undefined || compareVersions(version, rule.from) >= 0) && compareVersions(version, rule.fixedIn) < 0;
}

const lockfile = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8')) as {
  lockfileVersion: number;
  packages: Record<string, { version?: string }>;
};

/** Every installed copy of a package: the hoisted one and any nested under another package. */
function copiesOf(name: string): { path: string; version: string }[] {
  return Object.entries(lockfile.packages).flatMap(([path, entry]) =>
    (path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`)) && entry.version
      ? [{ path, version: entry.version }]
      : [],
  );
}

const rule = (name: string) => RULES.find((r) => r.name === name)!;

describe('dependency advisories', () => {
  it('reads every installed copy from a version 3 lockfile', () => {
    expect(lockfile.lockfileVersion).toBe(3);
    expect(copiesOf('astro')).toEqual([{ path: 'node_modules/astro', version: expect.any(String) }]);
  });

  it.each(RULES)('has no copy of $name that its advisories affect', (r) => {
    const vulnerable = copiesOf(r.name).filter((copy) => affected(r, copy.version));
    expect(vulnerable, `${r.name} needs ${r.fixedIn} or later: ${r.advisories}`).toEqual([]);
  });

  it.each([
    // The versions package-lock.json held before the update are caught...
    ['cross-spawn', '7.0.6', true],
    ['toml', '4.3.0', true],
    ['node-forge', '1.4.0', true],
    ['sharp', '0.34.5', true],
    ['fast-uri', '3.1.8', true],
    // ...up to each range's last affected version and pre-release...
    ['cross-spawn', '7.1.0', true],
    ['toml', '5.0.0', true],
    ['node-forge', '1.4.3', true],
    ['sharp', '0.35.5-rc.1', true],
    // ...while the fixed releases, later majors and versions before a range pass.
    ['cross-spawn', '7.1.1', false],
    ['cross-spawn', '8.0.0', false],
    ['cross-spawn', '6.0.6', false],
    ['toml', '5.0.1', false],
    ['node-forge', '1.4.4', false],
    ['sharp', '0.35.5', false],
    ['sharp', '0.36.0', false],
    ['fast-uri', '3.1.9', false],
    ['fast-uri', '4.2.4', false],
    ['fast-uri', '2.4.0', false],
  ] as const)('treats %s %s as affected: %s', (name, version, expected) => {
    expect(affected(rule(name), version)).toBe(expected);
  });
});
