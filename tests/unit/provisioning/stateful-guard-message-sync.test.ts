import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { STATEFUL_TYPES } from '../../../src/provisioning/stateful-types.js';
import { hasNoCloudControlHandlers } from '../../../src/provisioning/unsupported-types.js';
import { readEngineFamily } from '../_engine-family.js';

const REPO_ROOT = join(import.meta.dirname, '../../..');
const DEPLOY_ENGINE = readEngineFamily();
const STATEFUL_TYPES_SRC = readFileSync(
  join(REPO_ROOT, 'src/provisioning/stateful-types.ts'),
  'utf8'
);
const VERIFY_SH = readFileSync(
  join(REPO_ROOT, 'tests/integration/backup/verify.sh'),
  'utf8'
);

describe('the backup fixture greps strings cdkd still emits (#2553)', () => {
  it('the per-resource failure line is still `Failed to <op> <LogicalId>`', () => {
    expect(
      DEPLOY_ENGINE,
      'deploy-engine.ts no longer builds the per-resource failure line as ' +
        '`Failed to ${change.changeType.toLowerCase()} ${shownId}` — update the ' +
        "sentinel in tests/integration/backup/verify.sh's Phase 1b"
    ).toContain('`Failed to ${change.changeType.toLowerCase()} ${shownId}:');
    expect(VERIFY_SH).toContain("grep -qE 'Failed to (update|create|delete) Vault'");
  });

  it('the deploy still announces the stack with `Deploying stack:`', () => {
    expect(
      readFileSync(join(REPO_ROOT, 'src/cli/commands/deploy/command.ts'), 'utf8'),
      "deploy.ts no longer prints `Deploying stack:` — update the first sentinel in " +
        "tests/integration/backup/verify.sh's Phase 1b"
    ).toContain("cyan('Deploying stack:')");
    expect(VERIFY_SH).toContain("grep -q 'Deploying stack:'");
  });

  it('the property-driven guard still says `requires replacement (immutable property changed:`', () => {
    // The needle stays narrower than the shared guard phrase so the update-failure fallback cannot
    // satisfy the fixture.
    expect(
      DEPLOY_ENGINE,
      'the property-driven stateful guard reworded its refusal — update the ' +
        "GUARD_LINE needle in tests/integration/backup/verify.sh's Phase 1b"
    ).toContain('requires replacement (immutable property changed: ');
    expect(VERIFY_SH).toContain("grep -m1 'requires replacement (immutable property changed:'");
  });

  it('both guard sites still share `but it is a stateful resource`', () => {
    const occurrences = DEPLOY_ENGINE.split('but it is a stateful resource').length - 1;
    expect(
      occurrences,
      'the shared stateful-refusal phrase no longer appears at BOTH guard sites; ' +
        "the backup fixture's wording-drift arm keys on it"
    ).toBeGreaterThanOrEqual(2);
    expect(VERIFY_SH).toContain("grep -q 'but it is a stateful resource'");
  });

  it('the refusal still names the opt-in flag the fixture asserts and then uses', () => {
    // Search only the refusal's own template: the flag is also named in comments, so a whole-file
    // match would pass wrongly.
    const marker = 'requires replacement (immutable property changed: ';
    const start = DEPLOY_ENGINE.indexOf(marker);
    expect(start, 'the property-driven refusal template moved').toBeGreaterThan(0);
    const end = DEPLOY_ENGINE.indexOf("'STATEFUL_REPLACE_BLOCKED'", start);
    expect(end, 'the refusal no longer closes with STATEFUL_REPLACE_BLOCKED').toBeGreaterThan(
      start
    );
    const refusal = DEPLOY_ENGINE.slice(start, end);
    expect(
      refusal,
      'the property-driven refusal no longer names --force-stateful-recreation — the ' +
        'fixture asserts that flag in the refusal AND then passes it in Phase 1c'
    ).toContain('--force-stateful-recreation');
    expect(VERIFY_SH).toContain("'force-stateful-recreation'");
    expect(VERIFY_SH).toMatch(/\n\s+--force-stateful-recreation\n/);
  });

  it('the reason text the refusal interpolates is still the `always` one (source side only)', () => {
    expect(STATEFUL_TYPES_SRC).toContain("return 'destroy loses all data in the resource';");
  });

  it('the fixture still renames a property the schema marks createOnly', () => {
    const report = JSON.parse(
      readFileSync(join(REPO_ROOT, 'docs/_generated/stateful-candidates.json'), 'utf8')
    ) as { candidates: Array<{ typeName: string; createOnlyProperties: string[] }> };
    const vault = report.candidates.find((c) => c.typeName === 'AWS::Backup::BackupVault');
    expect(vault?.createOnlyProperties).toContain('/properties/BackupVaultName');
    expect(VERIFY_SH).toContain("'BackupVaultName'");
  });
});

const REASON_LITERALS: readonly string[] = (() => {
  const start = STATEFUL_TYPES_SRC.indexOf('export function renderStatefulReason');
  const end = STATEFUL_TYPES_SRC.indexOf('\n}', start);
  return [...STATEFUL_TYPES_SRC.slice(start, end).matchAll(/return '([^']*)';/g)].map((m) => m[1]!);
})();

const STOP_WORDS = new Set(['a', 'in', 'is', 'it', 'not', 'of', 'the', 'to']);

/**
 * Only pairs sharing 3+ words count (`log group` alone is ordinary prose); their sub-grams from 2
 * words up are blunt needles.
 */
const SHARED_PHRASES: readonly string[] = (() => {
  const runs = (lit: string, n: number): Set<string> => {
    const words = lit.split(' ');
    const out = new Set<string>();
    for (let i = 0; i + n <= words.length; i += 1) out.add(words.slice(i, i + n).join(' '));
    return out;
  };
  const longestShared = (a: string, b: string): string => {
    const max = Math.min(a.split(' ').length, b.split(' ').length);
    for (let n = max; n >= 1; n -= 1) {
      const inB = runs(b, n);
      for (const g of runs(a, n)) if (inB.has(g)) return g;
    }
    return '';
  };
  const out = new Set<string>();
  for (let i = 0; i < REASON_LITERALS.length; i += 1) {
    for (let j = i + 1; j < REASON_LITERALS.length; j += 1) {
      const longest = longestShared(REASON_LITERALS[i]!, REASON_LITERALS[j]!);
      const words = longest.split(' ');
      if (words.length < 3) continue;
      for (let n = 2; n <= words.length; n += 1) for (const g of runs(longest, n)) out.add(g);
    }
  }
  return [...out].filter((g) => !g.split(' ').every((w) => STOP_WORDS.has(w)));
})();

/**
 * Pinned, not scanned: a fixture with only a blunt needle would drop out of a derived list. Add
 * new fixtures here.
 */
const PINNED_FIXTURES: ReadonlyArray<readonly [string, string]> = [
  ['loggroup-never-expire-guard', 'log group is not provably empty'],
  ['recreate-via-cc-api', 'S3 bucket is not provably empty'],
  ['recreate-sns-topic-subscriptions', 'replacing this type may lose data'],
];

const fixtureText = (name: string): string => {
  const path = join(REPO_ROOT, 'tests/integration', name, 'verify.sh');
  if (!existsSync(path)) {
    throw new Error(
      `tests/integration/${name}/verify.sh does not exist. If the fixture was renamed or ` +
        `removed, update PINNED_FIXTURES; if its sentinel moved, update the needle beside it.`
    );
  }
  return readFileSync(path, 'utf8');
};

describe('a fixture sentinel still DISCRIMINATES one stateful reason (#2615)', () => {
  it('found every reason literal (floor, so every check below is non-vacuous)', () => {
    expect(REASON_LITERALS).toHaveLength(6);
  });

  it('two reasons DO share phrases, so the scan below has something to catch', () => {
    expect(SHARED_PHRASES).toContain('is not provably empty');
    expect(SHARED_PHRASES).toContain('not provably empty');
    expect(SHARED_PHRASES).toContain('provably empty');
  });

  it('pinned every fixture the two it.each blocks walk (floor, for the same reason)', () => {
    // Floor: it.each over an empty array registers zero tests without failing.
    expect(PINNED_FIXTURES).toHaveLength(3);
  });

  it.each(PINNED_FIXTURES)('%s greps the reason it is about, and only that one', (name, needle) => {
    const text = fixtureText(name);
    expect(
      text,
      `tests/integration/${name}/verify.sh no longer greps "${needle}". Either it was ` +
        're-anchored (update PINNED_FIXTURES) or its sentinel now asserts a sentence cdkd ' +
        'never emits on that path.'
    ).toContain(needle);
    const carriers = REASON_LITERALS.filter((lit) => lit.includes(needle));
    expect(
      carriers.length,
      `"${needle}" is contained in ${carriers.length} of renderStatefulReason's returned ` +
        `strings (${carriers.join(' | ')}). At 0 the fixture greps a sentence cdkd no longer ` +
        'emits; at 2+ its sentinel matches either reason and has stopped discriminating.'
    ).toBe(1);
  });

  it.each(PINNED_FIXTURES)('%s carries no BLUNT phrase outside a full reason', (name) => {
    let residue = fixtureText(name);
    for (const lit of REASON_LITERALS) residue = residue.split(lit).join('\u0000');
    const found = SHARED_PHRASES.filter((phrase) => residue.includes(phrase)).sort(
      (a, b) => b.length - a.length
    );
    expect(
      found,
      found.length === 0
        ? ''
        : `tests/integration/${name}/verify.sh keys on "${found[0]}", which ${REASON_LITERALS.filter(
            (l) => l.includes(found[0]!)
          ).length} of renderStatefulReason's returned strings contain. The sentinel still ` +
          'MATCHES and has stopped DISCRIMINATING, so every phase stays green while it proves ' +
          'nothing. Re-anchor it on the full sentence for the reason it means.'
    ).toEqual([]);
  });
});

describe('the healthimaging-stateful-update-fallback fixture greps strings cdkd still emits (#2515)', () => {
  const FIXTURE = 'tests/integration/healthimaging-stateful-update-fallback/verify.sh';
  const TYPE = 'AWS::HealthImaging::Datastore';
  const verify = (): string => readFileSync(join(REPO_ROOT, FIXTURE), 'utf8');
  const CREATE_ONLY_SRC = readFileSync(
    join(REPO_ROOT, 'src/provisioning/create-only-properties.ts'),
    'utf8'
  );
  const joined = (src: string, from: string, to: string): string => {
    const start = src.indexOf(from);
    expect(start, `"${from}" moved`).toBeGreaterThan(0);
    const end = src.indexOf(to, start);
    expect(end, `"${to}" no longer follows "${from}"`).toBeGreaterThan(start);
    return src.slice(start, end).replace(/`\s*\+\s*`/g, '');
  };

  it('the update-failure refusal still carries ARM_MARKER and names the consent flag', () => {
    const refusal = joined(
      DEPLOY_ENGINE,
      'cannot be updated in place by the ',
      "'STATEFUL_REPLACE_BLOCKED'"
    );
    expect(
      refusal,
      `the update-failure stateful refusal was reworded — update ARM_MARKER in ${FIXTURE}`
    ).toContain('cannot be updated in place by the provisioning layer it routes through');
    expect(refusal).toContain('but it is a stateful resource');
    expect(refusal).toContain('--force-stateful-recreation');
    const text = verify();
    expect(text).toContain(
      "ARM_MARKER='cannot be updated in place by the provisioning layer it routes through'"
    );
    expect(text).toContain("SHARED_MARKER='but it is a stateful resource'");
  });

  it('the property-driven refusal still starts PROPERTY_MARKER with the changed property', () => {
    const refusal = joined(
      DEPLOY_ENGINE,
      'requires replacement (immutable property changed: ',
      "'STATEFUL_REPLACE_BLOCKED'"
    );
    expect(refusal).toContain('requires replacement (immutable property changed: ${immutableProps}');
    expect(refusal).toContain('but it is a stateful resource');
    expect(verify()).toContain(
      "PROPERTY_MARKER='requires replacement (immutable property changed: Tags'"
    );
  });

  it('a failed create-only lookup logs LOOKUP_MARKER with SNAPSHOT_MARKER or REGISTRY_ONLY_MARKER', () => {
    const snapshotArm = CREATE_ONLY_SRC.indexOf(
      'return withSpecReplacementPaths(resourceType, snapshot);'
    );
    expect(snapshotArm, 'the snapshot arm moved').toBeGreaterThan(0);
    const reportLine = (from: number): string =>
      CREATE_ONLY_SRC.slice(from, CREATE_ONLY_SRC.indexOf(');', from)).replace(/`\s*\+\s*`/g, '');
    const snapshotReport = CREATE_ONLY_SRC.lastIndexOf('report(', snapshotArm);
    const noSnapshot = CREATE_ONLY_SRC.indexOf('report(', snapshotArm);
    expect(noSnapshot, 'the no-snapshot report() moved').toBeGreaterThan(snapshotArm);
    for (const line of [reportLine(snapshotReport), reportLine(noSnapshot)]) {
      expect(line).toContain(
        'Failed to resolve create-only properties for ${resourceType} via cloudformation:DescribeType'
      );
    }
    expect(reportLine(snapshotReport)).toContain(
      "Falling back to cdkd's bundled schema snapshot for this resource"
    );
    expect(reportLine(noSnapshot)).toContain(
      'Falling back to the registry-only replacement classification'
    );
    const text = verify();
    expect(text).toContain(
      'LOOKUP_MARKER="Failed to resolve create-only properties for ${TYPE} via cloudformation:DescribeType"'
    );
    expect(text).toContain(
      "REGISTRY_ONLY_MARKER='Falling back to the registry-only replacement classification'"
    );
    expect(text).toContain(
      'SNAPSHOT_MARKER="Falling back to cdkd\'s bundled schema snapshot for this resource"'
    );
  });

  it('the fallback replacement still logs REPLACING_MARKER', () => {
    expect(DEPLOY_ENGINE).toContain(
      '`UPDATE not supported for ${logicalId} (${resourceType}), replacing (DELETE → CREATE)`'
    );
    expect(verify()).toContain(
      'REPLACING_MARKER="UPDATE not supported for Datastore (${TYPE}), replacing"'
    );
    // `Datastore` in the needle is the logical id, i.e. the stack's construct id.
    expect(
      readFileSync(
        join(
          REPO_ROOT,
          'tests/integration/healthimaging-stateful-update-fallback/lib/healthimaging-stateful-update-fallback-stack.ts'
        ),
        'utf8'
      )
    ).toContain("new healthimaging.CfnDatastore(this, 'Datastore', {");
  });

  it('the subject takes the property-driven arm from the snapshot when the lookup fails (#8007)', () => {
    expect(existsSync(join(REPO_ROOT, 'tests/fixtures/cfn-schemas/AWS-HealthImaging-Datastore.json'))).toBe(false);
    expect(CREATE_ONLY_PATHS_SNAPSHOT.get(TYPE)).toContainEqual(['Tags']);
    expect(new ReplacementRulesRegistry().isClassified(TYPE, 'Tags')).toBe(false);
    expect(
      readFileSync(join(REPO_ROOT, 'src/provisioning/register-providers.ts'), 'utf8')
    ).not.toContain(`'${TYPE}'`);
    expect(hasNoCloudControlHandlers(TYPE)).toBe(false);
    expect(STATEFUL_TYPES.has(TYPE)).toBe(true);
    const report = JSON.parse(
      readFileSync(join(REPO_ROOT, 'docs/_generated/stateful-candidates.json'), 'utf8')
    ) as { candidates: Array<{ typeName: string; createOnlyProperties: string[] }> };
    expect(report.candidates.find((c) => c.typeName === TYPE)?.createOnlyProperties).toContain(
      '/properties/Tags'
    );
  });
});
