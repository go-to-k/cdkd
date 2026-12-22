import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { destroyRunnerSourceFiles } from './_destroy-runner-source.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function liveSource(relPath: string): string {
  const src = readFileSync(join(repoRoot, relPath), 'utf8');
  return src
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n');
}

interface LockSite {
  file: string;
  label: string;
  handler: string;
  acquire: string;
  alsoUnregisters?: string[];
}

const sites: LockSite[] = [
  {
    file: 'src/cli/commands/stack-lock-guard.ts',
    label: 'acquireStackLock (destroy)',
    handler: 'sigintHandler',
    acquire: 'lockManager.acquireLock(',
  },
  {
    file: 'src/deployment/deploy-engine/deploy-flow.ts',
    label: 'deploy',
    handler: 'sigintHandler',
    acquire: '.acquireLockWithRetry(',
  },
  {
    file: 'src/cli/commands/rollback/replay.ts',
    label: 'rollback',
    handler: 'sigintHandler',
    acquire: '.acquireLockWithRetry(',
    alsoUnregisters: ['unforwardSigterm()'],
  },
];

describe('SIGINT handler registration precedes lock acquisition (issue #1348)', () => {
  it.each(sites)('$file / $label registers its handler before acquiring', (site) => {
    const live = liveSource(site.file);
    const registerIdx = live.indexOf(`process.on('SIGINT', ${site.handler})`);
    expect(
      registerIdx,
      `${site.file} / ${site.label}: registration of ${site.handler} not found`
    ).toBeGreaterThan(-1);

    // Stop at the next registration, or one moved below its acquire matches the next site's
    // acquire.
    const nextRegisterIdx = live.indexOf(`process.on('SIGINT',`, registerIdx + 1);
    const searchEnd = nextRegisterIdx > -1 ? nextRegisterIdx : live.length;
    const acquireIdx = live.indexOf(site.acquire, registerIdx);
    expect(
      acquireIdx,
      `${site.file} / ${site.label}: no lock acquisition after the ${site.handler} registration — ` +
        `either the handler is registered AFTER the acquire (the issue #1348 defect) or the site is gone`
    ).toBeGreaterThan(-1);
    expect(
      acquireIdx,
      `${site.file} / ${site.label}: the first acquire after the ${site.handler} registration ` +
        `belongs to a LATER site — this site's own acquire is above its registration, ` +
        `which is the issue #1348 defect`
    ).toBeLessThan(searchEnd);
  });

  it.each(sites)('$file / $label cleans its listener up when the acquire fails', (site) => {
    const live = liveSource(site.file);
    const registerIdx = live.indexOf(`process.on('SIGINT', ${site.handler})`);
    const acquireIdx = live.indexOf(site.acquire, registerIdx);
    // Bounded by the next registration and 900 chars, so a `finally`'s removeListener cannot
    // satisfy this.
    const nextRegisterIdx = live.indexOf(`process.on('SIGINT',`, registerIdx + 1);
    const hardEnd = nextRegisterIdx > -1 ? nextRegisterIdx : live.length;
    const window = live.slice(acquireIdx, Math.min(acquireIdx + 900, hardEnd));
    expect(
      window.includes(`process.removeListener('SIGINT', ${site.handler})`),
      `${site.file} / ${site.label}: no ${site.handler} cleanup on the acquire-failure path`
    ).toBe(true);
    for (const also of site.alsoUnregisters ?? []) {
      expect(
        window.includes(also),
        `${site.file} / ${site.label}: acquire-failure path must also run ${also}`
      ).toBe(true);
    }
  });

  it('covers every acquire site in the pinned files', () => {
    const perFile = new Map<string, number>();
    for (const site of sites) perFile.set(site.file, (perFile.get(site.file) ?? 0) + 1);

    for (const [file, expected] of perFile) {
      const live = liveSource(file);
      const acquires = live.split(/\.acquireLock(?:WithRetry)?\(/).length - 1;
      expect(
        acquires,
        `${file}: ${acquires} lock acquisition(s) in source but ${expected} pinned — ` +
          `add the new site to \`sites\` (with its own SIGINT handler)`
      ).toBe(expected);
    }
  });

  it('the rollback family takes the lock only at its pinned site (go-to-k/cdkd#5835)', () => {
    const dir = 'src/cli/commands/rollback';
    const family = [
      'src/cli/commands/rollback.ts',
      ...readdirSync(join(repoRoot, dir), { recursive: true, encoding: 'utf8' })
        .filter((name) => name.endsWith('.ts'))
        .map((name) => `${dir}/${name.split('\\').join('/')}`),
    ];
    expect(family.length).toBeGreaterThan(2);
    const acquiring = Object.fromEntries(
      family
        .map((file) => [file, liveSource(file).split(/\.acquireLock(?:WithRetry)?\(/).length - 1])
        .filter(([, n]) => n !== 0)
    );
    expect(acquiring).toEqual({ 'src/cli/commands/rollback/replay.ts': 1 });
  });

  it('destroy-runner takes the lock ONLY through the stack-lock guard (go-to-k/cdkd#2174)', () => {
    const files = destroyRunnerSourceFiles();
    expect(files.length).toBeGreaterThanOrEqual(8);
    const live = files.map(liveSource).join('\n');
    expect(live.split(/\.acquireLock(?:WithRetry)?\(/).length - 1).toBe(0);
    expect(live.includes(`process.on('SIGINT'`)).toBe(false);
    expect(live.split(/\bacquireStackLock\(/).length - 1).toBe(3);
  });

  it('the stack-lock guard gates its force-quit best-effort release on lock ownership', () => {
    const live = liveSource('src/cli/commands/stack-lock-guard.ts');
    const flag = 'lockHeld';
    expect(live.includes(`let ${flag} = false`), `${flag} not declared false`).toBe(true);
    expect(live.includes(`${flag} = true`), `${flag} never set`).toBe(true);
    const gateIdx = live.indexOf(`if (${flag}) {`);
    expect(gateIdx, `${flag}: no ownership gate in a force-quit handler`).toBeGreaterThan(-1);
    const releaseIdx = live.indexOf('void lockManager.releaseLock(', gateIdx);
    expect(
      releaseIdx,
      `${flag}: best-effort release must come AFTER the ownership gate`
    ).toBeGreaterThan(gateIdx);
  });
});
