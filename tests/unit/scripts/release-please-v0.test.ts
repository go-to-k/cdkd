import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { describe, expect, it } from 'vite-plus/test';

/** cdkd must stay at major 0; change these version assertions only for a deliberate 1.0.0. */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

describe('release-please v0 fence', () => {
  it('release-please splices the next entry at the TOP of CHANGELOG.md', () => {
    // First regex copies release-please's version-header regex (re-check on pin bumps); the second
    // also catches H1.
    const changelog = readFileSync(join(repoRoot, 'CHANGELOG.md'), 'utf8');
    const spliceAt = changelog.search(/\n###? v?[0-9[]/s);
    expect(spliceAt, 'no version header release-please could splice against').toBeGreaterThan(-1);
    const firstHeaderAt = changelog.search(/^#{1,3} v?[0-9[]/m);
    expect(firstHeaderAt, 'no version header at all').toBeGreaterThan(-1);
    expect(
      spliceAt + 1,
      'release-please would file the next release BELOW the newest entry: ' +
        'restore the `# Changelog` title block, or demote a top H1 version header to `## [`',
    ).toBe(firstHeaderAt);
  });

  it('no CHANGELOG.md version header is left at H1', () => {
    const changelog = readFileSync(join(repoRoot, 'CHANGELOG.md'), 'utf8');
    const h1Versions = changelog.match(/^# v?[0-9[].*$/gm) ?? [];
    expect(h1Versions, 'H1 version headers must be H2').toEqual([]);
    // Floor set at the measured entry count, not below it: the count only grows, so it never fails
    // falsely, while a slack floor would miss lost entries.
    expect(
      changelog.match(/^## v?[0-9[]/gm)?.length ?? 0,
      'a CHANGELOG version entry went missing — re-measure only if the removal was deliberate',
    ).toBeGreaterThanOrEqual(878);
  });

  it('bump-minor-pre-major keeps breaking changes below 1.0.0', () => {
    const config = JSON.parse(readFileSync(join(repoRoot, 'release-please-config.json'), 'utf8'));
    const pkg = config.packages?.['.'];
    expect(pkg).toBeDefined();
    expect(pkg['release-type']).toBe('node');
    expect(pkg['bump-minor-pre-major']).toBe(true);
  });

  it('release PR titles keep the chore(release) convention', () => {
    const config = JSON.parse(readFileSync(join(repoRoot, 'release-please-config.json'), 'utf8'));
    const pattern = config.packages?.['.']?.['pull-request-title-pattern'];
    expect(pattern).toMatch(/^chore\(release\): /);
    expect(pattern).toContain('${version}');
  });

  it('the tracked versions are still 0.x', () => {
    const manifest = JSON.parse(
      readFileSync(join(repoRoot, '.release-please-manifest.json'), 'utf8'),
    );
    expect(manifest['.']).toMatch(/^0\./);
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
    expect(pkg.version).toMatch(/^0\./);
  });

  it('the publish job refuses a non-0 major before npm publish', () => {
    const workflow = parseYaml(
      readFileSync(join(repoRoot, '.github/workflows/release.yml'), 'utf8'),
    );
    const publish = workflow.jobs?.publish;
    expect(publish).toBeDefined();
    // Exact match: an `always() || ...` weakening must fail.
    expect(publish.if).toBe("${{ needs.release-please.outputs.release_created == 'true' }}");
    expect(publish.permissions?.['id-token']).toBe('write');
    expect(publish.environment).toBe('npm-publish');

    const steps: Array<{ run?: string; name?: string }> = publish.steps;
    const guard = steps.find((s) => s.run?.includes('"$MAJOR" != "0"'));
    expect(guard, 'v0 guard step missing from the publish job').toBeDefined();
    // Bound each arm at its first `fi`, so a sibling arm's `exit 1` cannot satisfy it.
    const pkgArm = guard!.run!.match(
      /if \[ "\$PKG_VERSION" != "\$VERSION" \]; then\n([^]*?)\nfi\n/,
    );
    expect(pkgArm, 'PKG_VERSION mismatch arm missing').not.toBeNull();
    expect(pkgArm![1]).toContain('exit 1');
    const majorArm = guard!.run!.match(/if \[ "\$MAJOR" != "0" \]; then\n([^]*?)\nfi\n/);
    expect(majorArm, 'MAJOR != 0 arm missing').not.toBeNull();
    expect(majorArm![1]).toContain('exit 1');
    expect(guard?.run).toContain('0.*)');
    expect(guard?.run).toMatch(/\*\)\n[^]*?\bexit 1\n/);

    const guardIndex = steps.indexOf(guard!);
    // Exact pin: publish must stay staged (awaits maintainer 2FA), and any added flag must be
    // deliberate.
    const publishIndex = steps.findIndex((s) => s.run?.trim() === 'npm stage publish');
    expect(
      publishIndex,
      'no step whose run is exactly `npm stage publish` (a flag change must update this pin)',
    ).toBeGreaterThan(-1);
    expect(
      steps.some((s) => /(^|\s)npm publish(\s|$)/m.test(s.run ?? '')),
      'a direct `npm publish` bypasses the staged approval',
    ).toBe(false);
    expect(guardIndex, 'v0 guard must run before npm publish').toBeLessThan(publishIndex);

    expect(workflow.jobs['release-please'].outputs?.sha).toBe('${{ steps.release.outputs.sha }}');
    const checkout = (publish.steps as Array<{ uses?: string; with?: Record<string, unknown> }>).find(
      (s) => s.uses?.startsWith('actions/checkout@'),
    );
    expect(checkout?.with?.ref).toBe('${{ needs.release-please.outputs.sha }}');
    const tagGuard = steps.find((s) => s.run?.includes('"$tagged" != "$SHA"'));
    expect(tagGuard, 'tag-commit guard step missing from the publish job').toBeDefined();
    expect(tagGuard!.run!).toMatch(/if \[ "\$tagged" != "\$SHA" \]; then\n[^]*?\bexit 1\n/);
    expect(steps.indexOf(tagGuard!)).toBeLessThan(publishIndex);
  });

  it('the release-please action is pinned to a full commit sha', () => {
    const workflow = parseYaml(
      readFileSync(join(repoRoot, '.github/workflows/release.yml'), 'utf8'),
    );
    const steps: Array<{ uses?: string }> = workflow.jobs['release-please'].steps;
    const action = steps.find((s) => s.uses?.startsWith('googleapis/release-please-action@'));
    expect(action).toBeDefined();
    expect(action?.uses).toMatch(/@[0-9a-f]{40}( |$)/);
  });
});
