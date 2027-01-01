/**
 * go-to-k/cdkd#8224: `ResourceState.ccUnsetKeysAtCapture` describes ONE full
 * Cloud Control read, so it is stamped only beside a writer that installs one,
 * and only through `stampCcUnsetKeysAtCapture`.
 *
 * Generated over the tree: every `src/` file that assigns `observedProperties`
 * must carry a decision below, so a NEW writer fails until someone decides
 * whether it installs a full read (stamp) or transforms an existing bag
 * (leave: a key the list names and the bag holds is compared as recorded).
 */
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { stampCcUnsetKeysAtCapture } from '../../../src/provisioning/cc-unset-at-capture.js';
import type { ResourceState } from '../../../src/types/state.js';

const ROOT = resolve(__dirname, '../../..');

/** The writers that install a full read and stamp the list beside it. */
const STAMPS = [
  'src/cli/commands/import/observed-capture.ts',
  'src/cli/commands/state/refresh-observed-stack.ts',
  'src/deployment/deploy-engine/observed-capture.ts',
  'src/deployment/rollback-executor/replay-observed-refresh.ts',
];

/** Every other writer of `observedProperties`, and why it leaves the list. */
const LEAVES: Readonly<Record<string, string>> = {
  'src/deployment/read-current-state-context.ts':
    'a sibling record handed to a read, never saved (go-to-k/cdkd#9645)',
  'src/deployment/cross-stack-writers.ts':
    'a record of another stack handed to a read, never saved (go-to-k/cdkd#9645)',
  'src/deployment/rollback-executor/prior-baseline.ts':
    'a copy the rollback re-read is compared with, never saved (go-to-k/cdkd#9067)',
  'src/cli/commands/drift/accept.ts':
    'writes accepted live values into the bag; listAcceptedRemovals adds a key it accepts as removed',
  'src/cli/commands/drift/revert-deploy-sent.ts':
    'a copy for the drift comparator, never saved (go-to-k/cdkd#9789)',
  'src/cli/commands/drift/revert-own-order.ts':
    'moves list elements inside the same bag (go-to-k/cdkd#9858); keys unchanged',
  'src/provisioning/providers/elbv2/oidc-secret.ts':
    'removes one member (an older capture of an OIDC client secret) from the same bag; keys unchanged',
  'src/cli/commands/drift/revert.ts': 'writes the reverted values back; keys it adds are compared',
  'src/cli/commands/scrub/noecho.ts': 'masks values of the same bag; keys unchanged',
  'src/cli/commands/scrub/stack-resolve.ts': 'reads the bag for scrubbing',
  'src/cli/commands/scrub/stack-rewrite.ts': 'masks values of the same bag; keys unchanged',
  'src/cli/commands/scrub/twin-references.ts': 'masks values of the same bag; keys unchanged',
  'src/cli/commands/scrub/unpositioned.ts': 'masks values of the same bag; keys unchanged',
  'src/deployment/deploy-engine/noecho.ts': 'masks values of the same bag; keys unchanged',
  'src/deployment/secret-redaction/off-template-echo.ts': 'redacts the same bag; keys unchanged',
  'src/deployment/secret-redaction/redact-state/unheld-secrets.ts':
    'hides an earlier secret in the same bag at persist (go-to-k/cdkd#9626); keys unchanged',
  'src/deployment/secret-redaction/redact-state/scrub-record.ts':
    'redacts the same bag at persist; keys unchanged',
  'src/deployment/sibling-redacted-baselines.ts':
    'takes members a redacted sibling may own out of the same bag; a dropped key stays unset to this record',
  'src/deployment/secret-redaction/stored-reference-positions.ts':
    'redacts the same bag; keys unchanged',
  'src/deployment/ssm-slashed-name-heal.ts': 'respells one value of the same bag',
  'src/deployment/unsettled-convergence.ts':
    'a revert proof copying one restored snapshot member for a removal it kept unsettled; never on a Cloud Control record, which the proof skips (go-to-k/cdkd#8464)',
  'src/deployment/stack-records-scope.ts':
    'drops sibling-owned members; a dropped key the list names stays unset to this record',
  'src/provisioning/readback-key-aliases.ts': 'respells a key of an earlier record, never saved',
  'src/provisioning/exclusive-modes.ts':
    "on load by drift, drops a stored snapshot's settings of another mode, and lists them when the record has a list",
  'src/provisioning/cloud-control/versioned-read-members.ts':
    'on load, takes a member from the version object an earlier read stored, and lists it when that version holds none (go-to-k/cdkd#9269)',
  'src/deployment/deploy-engine/observed-capture-expected.ts':
    "the deploy-start refresh's install, called from the drain, which stamps the list right after it (go-to-k/cdkd#8661)",
  'src/deployment/deploy-engine/observed-capture-unapplied.ts':
    'puts the sent value at keys the stored read holds, so no key becomes unset (go-to-k/cdkd#9094)',
  'src/deployment/earlier-comparison.ts':
    'puts what a save writes in place of a reference text at a key the bag already holds; keys unchanged',
  'src/provisioning/unread-keys.ts':
    'called after the stamp: takes the keys the read could not get out of the bag and out of the list',
  'src/deployment/expected-baseline.ts':
    'a copy for the drift comparator, never saved; only members of a held key are added (go-to-k/cdkd#9920)',
  'src/deployment/unsent-baseline.ts': 'a copy for the drift comparator, never saved (go-to-k/cdkd#8969)',
  'src/deployment/unsent-members.ts': 'a copy for the drift comparator, never saved (go-to-k/cdkd#9714)',
  'src/deployment/rollback-executor/replay-masked-baseline.ts':
    'takes single keys of a read; relistTakenKeys lists the ones it drops and unlists the others (go-to-k/cdkd#9184)',
  'src/deployment/rollback-executor/revision-readers.ts':
    'restores an older revision whole, its own list with it',
  'src/deployment/rollback-executor/replay-failed-replaced-deleted.ts':
    'drops the deleted copy stale bag AND its list',
  'src/deployment/rollback-executor/replay-reverse-replacement/finish.ts':
    'drops the deleted copy stale bag AND its list',
};

const strip = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
const srcFiles = execFileSync('git', ['ls-files', 'src'], { cwd: ROOT, encoding: 'utf8' })
  .trim()
  .split('\n')
  .filter((f) => f.endsWith('.ts') && !f.startsWith('src/types/'));
const code = new Map(srcFiles.map((f) => [f, strip(readFileSync(join(ROOT, f), 'utf8'))]));

const WRITES_OBSERVED =
  /\bobservedProperties\s*=(?!=)|[{,(\s]observedProperties:\s*(?!Record|undefined\b)[^\s]|\[\s*['"`]observedProperties['"`]\s*\]\s*=(?!=)/;
const WRITES_LIST =
  /\bccUnsetKeysAtCapture\s*=(?!=)|[{,(\s]ccUnsetKeysAtCapture:\s*(?!_)[^\s]|\[\s*['"`]ccUnsetKeysAtCapture['"`]\s*\]\s*=(?!=)|defineProperty\([^)]*['"`]ccUnsetKeysAtCapture/;

describe('who writes the unset-key list (#8224)', () => {
  it('decides every writer of observedProperties', () => {
    const writers = [...code].filter(([, t]) => WRITES_OBSERVED.test(t)).map(([f]) => f).sort();
    expect(writers.length).toBeGreaterThanOrEqual(20);
    expect(writers).toEqual([...STAMPS, ...Object.keys(LEAVES)].sort());
  });

  it('stamps only through the helper, at each full-read writer', () => {
    const assigners = [...code].filter(([, t]) => WRITES_LIST.test(t)).map(([f]) => f);
    // An unread key is not an unset one, so unread-keys.ts only takes keys out of the list.
    expect(assigners).toEqual([
      'src/provisioning/cc-unset-at-capture.ts',
      // The earlier read held a stale value there, so it never listed the key.
      'src/provisioning/cloud-control/versioned-read-members.ts',
      'src/provisioning/exclusive-modes.ts',
      'src/provisioning/unread-keys.ts',
    ]);
    expect(code.get('src/provisioning/unread-keys.ts')).toMatch(
      /ccUnsetKeysAtCapture = record\.ccUnsetKeysAtCapture\.filter\(\(key\) => !unread\.has\(key\)\)/
    );
    // The two rollback re-create paths drop the deleted copy's list with its bag.
    for (const file of [
      'src/deployment/rollback-executor/replay-failed-replaced-deleted.ts',
      'src/deployment/rollback-executor/replay-reverse-replacement/finish.ts',
    ]) {
      expect(code.get(file)).toMatch(/ccUnsetKeysAtCapture:\s*_\w+,[\s\S]*?\.\.\.prevRecord\s*\}\s*=\s*prev/);
    }
    const stampers = [...code]
      .filter(([f, t]) => f !== 'src/provisioning/cc-unset-at-capture.ts' && /\bstampCcUnsetKeysAtCapture\(/.test(t))
      .map(([f]) => f)
      .sort();
    expect(stampers).toEqual(STAMPS);
  });
});

describe('every rollback re-read passes the route it read through (#8234)', () => {
  it('each withRefreshedObservedBaseline call names routedTo', () => {
    const calls = [...code].flatMap(([file, text]) =>
      [...text.matchAll(/\bwithRefreshedObservedBaseline\(/g)]
        .filter((m) => !/function\s+$/.test(text.slice(Math.max(0, m.index - 30), m.index)))
        .map((m) => [file, text.slice(m.index, m.index + 900)] as const)
    );
    // The four replay arms: revert, failed update, failed replacement, reverse replacement.
    expect(calls.length).toBeGreaterThanOrEqual(4);
    for (const [file, call] of calls) {
      expect(call, file).toMatch(/\brouted(To)?\s*[:,]/);
    }
  });
});

describe('stampCcUnsetKeysAtCapture (#8224)', () => {
  const base = (over: Partial<ResourceState>): ResourceState => ({
    physicalId: 'p',
    resourceType: 'AWS::SNS::Topic',
    properties: { TopicName: 't' },
    observedProperties: { TopicName: 't', TopicArn: 'arn' },
    provisionedBy: 'cc-api',
    ...over,
  });

  it('lists the snapshot keys a cc-api read lacked and the template did not declare', () => {
    const record = base({});
    stampCcUnsetKeysAtCapture(record);
    expect(record.ccUnsetKeysAtCapture).toContain('DisplayName');
    expect(record.ccUnsetKeysAtCapture).not.toContain('TopicName');
    expect(record.ccUnsetKeysAtCapture).not.toContain('TopicArn');
    expect(record.ccUnsetKeysAtCapture).toEqual([...record.ccUnsetKeysAtCapture!].sort());
  });

  it('removes a list off the Cloud Control route, or for a type the snapshot lacks', () => {
    const sdk = base({ provisionedBy: 'sdk', ccUnsetKeysAtCapture: ['DisplayName'] });
    stampCcUnsetKeysAtCapture(sdk);
    expect(sdk).not.toHaveProperty('ccUnsetKeysAtCapture');
    const custom = base({ resourceType: 'Custom::Thing', ccUnsetKeysAtCapture: ['X'] });
    stampCcUnsetKeysAtCapture(custom);
    expect(custom).not.toHaveProperty('ccUnsetKeysAtCapture');
  });
});
