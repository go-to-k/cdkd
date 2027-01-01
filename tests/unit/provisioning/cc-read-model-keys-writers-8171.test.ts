/**
 * go-to-k/cdkd#8171: `ResourceState.ccReadModelOmittedKeys` is the ONE proof that a
 * Cloud Control read model omits a key, so only the capture right after
 * cdkd's own create / update writes it. Every other writer of
 * `observedProperties` (a read that followed no write of cdkd's, or a
 * transform of an existing bag) must not set it.
 *
 * Generated over the tree: every `src/` file that assigns `observedProperties`
 * must carry a decision below, so a NEW writer fails until someone decides
 * what it means for the key list; and `ccReadModelOmittedKeys` may be assigned only
 * in the own-write capture, or CARRIED by the rollback keep (go-to-k/cdkd#8184:
 * the forward record's entry for the same kept value, never minted).
 */
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';

const ROOT = resolve(__dirname, '../../..');

/** Each writer of `observedProperties`, and why it leaves `ccReadModelOmittedKeys` alone. */
const DECISIONS: Readonly<Record<string, string>> = {
  'src/deployment/deploy-engine/observed-capture.ts':
    'THE writer: stamps the key list only for an afterOwnWrite capture on a cc-api record; the deploy-start refresh and masked re-capture do not',
  'src/cli/commands/state/refresh-observed-stack.ts':
    'a read that followed no write of cdkd: keeps the last own-write key list (spread)',
  'src/cli/commands/import/observed-capture.ts':
    'an imported record was never written by cdkd: no key list, so an omission only warns',
  'src/cli/commands/drift/accept.ts':
    'rewrites the baseline from an out-of-band read: keeps the own-write key list',
  'src/cli/commands/drift/revert-deploy-sent.ts':
    'a copy for the drift comparator, never saved (go-to-k/cdkd#9789)',
  'src/cli/commands/drift/revert-own-order.ts':
    'moves list elements inside the same bag (go-to-k/cdkd#9858); keys unchanged',
  'src/provisioning/providers/elbv2/oidc-secret.ts':
    'removes one member (an older capture of an OIDC client secret) from the same bag: keeps the key list',
  'src/cli/commands/drift/revert.ts':
    'a revert re-reads AWS, not an own create/update capture: keeps the key list',
  'src/cli/commands/scrub/noecho.ts': 'masks values of the same bag; keys unchanged',
  'src/cli/commands/scrub/stack-resolve.ts': 'reads the bag for scrubbing; no key list',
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
    'takes members a redacted sibling may own out of the same bag; the own-write key list is separate',
  'src/deployment/secret-redaction/stored-reference-positions.ts':
    'redacts the same bag; keys unchanged',
  'src/deployment/ssm-slashed-name-heal.ts': 'respells one value of the same bag',
  'src/deployment/unsettled-convergence.ts':
    'a revert proof copying one restored snapshot member for a removal it kept unsettled; never on a Cloud Control record, which the proof skips (go-to-k/cdkd#8464)',
  'src/deployment/stack-records-scope.ts':
    'drops sibling-owned members from the drift baseline; the own-write key list is separate',
  'src/provisioning/readback-key-aliases.ts': 'respells a key of an earlier record, never saved',
  'src/provisioning/exclusive-modes.ts':
    "on load by drift, drops a stored snapshot's settings of another mode: no own write",
  'src/provisioning/cloud-control/versioned-read-members.ts':
    'on load, takes a member from the version object an earlier read stored: no own write (go-to-k/cdkd#9269)',
  'src/deployment/deploy-engine/observed-capture-expected.ts':
    "the deploy-start refresh's install (go-to-k/cdkd#8661): no own write, so no key list",
  'src/deployment/deploy-engine/observed-capture-unapplied.ts':
    'puts the sent value at keys the stored read holds, after the drain listed the keys (go-to-k/cdkd#9094)',
  'src/deployment/earlier-comparison.ts':
    'puts what a save writes in place of a reference text at a key the bag already holds; keys unchanged',
  'src/provisioning/unread-keys.ts':
    'takes the keys a read could not get out of the same bag; the own-write key list is separate',
  'src/deployment/read-current-state-context.ts':
    'a sibling record handed to a read, never saved (go-to-k/cdkd#9645)',
  'src/deployment/cross-stack-writers.ts':
    'a record of another stack handed to a read, never saved (go-to-k/cdkd#9645)',
  'src/deployment/expected-baseline.ts':
    'a copy for the drift comparator, never saved; only members of a held key are added (go-to-k/cdkd#9920)',
  'src/deployment/unsent-baseline.ts': 'a copy for the drift comparator, never saved (go-to-k/cdkd#8969)',
  'src/deployment/unsent-members.ts': 'a copy for the drift comparator, never saved (go-to-k/cdkd#9714)',
  'src/deployment/rollback-executor/prior-baseline.ts':
    'a copy the rollback re-read is compared with, never saved (go-to-k/cdkd#9067)',
  'src/deployment/rollback-executor/replay-masked-baseline.ts':
    'a rollback replay re-read of single keys, not an own create/update capture: keeps the restored key list',
  'src/deployment/rollback-executor/revision-readers.ts':
    'restores an older revision whole: its key list belongs to its own properties',
  'src/deployment/rollback-executor/replay-observed-refresh.ts':
    'a rollback replay re-read, not an own create/update capture: keeps the restored key list',
  'src/deployment/rollback-executor/replay-failed-replaced-deleted.ts':
    'drops the deleted copy stale observed bag AND its key list (the re-created resource has none)',
  'src/deployment/rollback-executor/replay-reverse-replacement/finish.ts':
    'drops the deleted copy stale observed bag AND its key list (the re-created resource has none)',
};

const strip = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
// `git ls-files`: the tracked set CI checks out (a .git-less extract fails here,
// which a probe in such an extract must shim).
const srcFiles = execFileSync('git', ['ls-files', 'src'], { cwd: ROOT, encoding: 'utf8' })
  .trim()
  .split('\n')
  .filter((f) => f.endsWith('.ts') && !f.startsWith('src/types/'));
const code = new Map(srcFiles.map((f) => [f, strip(readFileSync(join(ROOT, f), 'utf8'))]));

const WRITES_OBSERVED =
  /\bobservedProperties\s*=(?!=)|[{,(\s]observedProperties:\s*(?!Record|undefined\b)[^\s]|\[\s*['"`]observedProperties['"`]\s*\]\s*=(?!=)/;
const WRITES_KEYS =
  /\bccReadModelOmittedKeys\s*=(?!=)|[{,(\s]ccReadModelOmittedKeys:\s*(?!_)[^\s]|\[\s*['"`]ccReadModelOmittedKeys['"`]\s*\]\s*=(?!=)|defineProperty\([^)]*['"`]ccReadModelOmittedKeys/;

describe('who writes the own-write key list (#8171)', () => {
  it('decides every writer of observedProperties, and lists none that no longer writes it', () => {
    const writers = [...code].filter(([, t]) => WRITES_OBSERVED.test(t)).map(([f]) => f).sort();
    // A literal floor, so a dead scan cannot pass.
    expect(writers.length).toBeGreaterThanOrEqual(20);
    expect(writers, 'a writer of observedProperties needs a ccReadModelOmittedKeys decision').toEqual(
      Object.keys(DECISIONS).sort()
    );
  });

  it('lets only the own-write capture assign ccReadModelOmittedKeys, and the rollback keep carry it', () => {
    const writers = [...code].filter(([, t]) => WRITES_KEYS.test(t)).map(([f]) => f).sort();
    expect(writers).toEqual([
      'src/deployment/deploy-engine/observed-capture.ts',
      // go-to-k/cdkd#8184: `withCarriedReadbackProof` copies the forward
      // record's entry for a kept key holding the same value; it mints none.
      'src/deployment/rollback-executor/replay-cc-removal-keep.ts',
    ]);
  });

  it("drops the key list wherever a record drops a deleted copy's stale observed bag", () => {
    // Every site that destructures `observedProperties` away (a re-created
    // resource's record) must take the key list with it.
    const droppers = [...code].filter(([, t]) => /observedProperties:\s*_\w+/.test(t));
    expect(droppers.length).toBeGreaterThanOrEqual(2);
    const keeping = droppers
      .filter(([, t]) => !/ccReadModelOmittedKeys:\s*_\w+/.test(t))
      .map(([f]) => f);
    expect(keeping).toEqual([]);
  });
});

describe('the own-write mark follows the latest capture (#8171)', async () => {
  const { ObservedCapture } = await import('../../../src/deployment/deploy-engine/observed-capture.js');
  const make = () =>
    new ObservedCapture({
      logger: { debug: () => {}, warn: () => {} },
      options: { captureObservedState: true, dryRun: false },
      resolver: {} as never,
      providerRegistry: {} as never,
      printingSecretsFor: () => undefined,
      fingerprintNoEchoValues: () => undefined,
      provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
    });
  const provider = { readCurrentState: async () => ({ Path: '/' }) } as never;
  const record = (): Record<string, import('../../../src/types/state.js').ResourceState> => ({
    R: {
      physicalId: 'p',
      resourceType: 'AWS::IAM::VirtualMFADevice',
      provisionedBy: 'cc-api',
      properties: { Tags: [{ Key: 'k', Value: 'v' }] },
      attributes: {},
      dependencies: [],
    },
  });
  const own = { sent: ['Tags'] };

  it('stamps an own-write capture drained as is', async () => {
    const c = make();
    const state = record();
    c.kickOffObservedCapture(provider, 'R', 'p', 'T', {}, { afterOwnWrite: true }, undefined, undefined, own);
    await c.drainObservedCaptures(state, {});
    expect(state['R']!.ccReadModelOmittedKeys).toEqual(['Tags']);
  });

  it('does not stamp when a later non-own capture of the same id supersedes it', async () => {
    const c = make();
    const state = record();
    c.kickOffObservedCapture(provider, 'R', 'p', 'T', {}, { afterOwnWrite: true }, undefined, undefined, own);
    c.kickOffObservedCapture(provider, 'R', 'p', 'T', {});
    await c.drainObservedCaptures(state, {});
    expect(state['R']!.observedProperties).toEqual({ Path: '/' });
    expect(state['R']!.ccReadModelOmittedKeys).toBeUndefined();
  });

  it('forgets the mark after a drain, so a later non-own capture never stamps', async () => {
    const c = make();
    c.kickOffObservedCapture(provider, 'R', 'p', 'T', {}, { afterOwnWrite: true }, undefined, undefined, own);
    await c.drainObservedCaptures(record(), {});
    const state = record();
    c.kickOffObservedCapture(provider, 'R', 'p', 'T', {});
    await c.drainObservedCaptures(state, {});
    expect(state['R']!.ccReadModelOmittedKeys).toBeUndefined();
  });
});

describe('what an own write counts as sent (#8171)', async () => {
  const { ownWriteSentOf, readModelOmittedKeys } = await import(
    '../../../src/deployment/deploy-engine/own-write-omissions.js'
  );
  const { patchWrittenTopLevelKeys } = await import(
    '../../../src/provisioning/cc-readback-omitted-removals.js'
  );

  it('takes the provider-reported keys, carrying the earlier proof on an in-place update', () => {
    expect(ownWriteSentOf({ sentTopLevelKeys: ['Y'] }, { ccReadModelOmittedKeys: ['Old'] })).toEqual({
      sent: ['Y'],
      previousOmitted: ['Old'],
      inPlace: true, // go-to-k/cdkd#8255
    });
    // A held / dropped key the provider did not report is never proven.
    const own = ownWriteSentOf({ sentTopLevelKeys: ['Y'] }, {})!;
    expect(readModelOmittedKeys(own, { Y: 2 }, { Secret: '***', Y: 2 })).toEqual([]);
  });

  it('a create or a replacement inside update() carries no earlier proof; unknown sends prove nothing new', () => {
    expect(ownWriteSentOf({ sentTopLevelKeys: ['A'] })).toEqual({ sent: ['A'] });
    expect(
      ownWriteSentOf({ sentTopLevelKeys: ['A'], wasReplaced: true }, { ccReadModelOmittedKeys: ['B'] })
    ).toEqual({ sent: ['A'] });
    expect(ownWriteSentOf({})).toBeUndefined();
    expect(ownWriteSentOf({ wasReplaced: true }, { ccReadModelOmittedKeys: ['B'] })).toBeUndefined();
    expect(ownWriteSentOf({}, { ccReadModelOmittedKeys: ['B'] })).toEqual({
      sent: [],
      previousOmitted: ['B'],
      inPlace: true,
    });
  });

  it('carries an earlier entry while the read still lacks it and the record holds it', () => {
    const own = { sent: [], previousOmitted: ['Tags', 'Gone', 'Back'] };
    expect(readModelOmittedKeys(own, { Back: 1 }, { Tags: [1], Back: 1 })).toEqual(['Tags']);
  });

  it("reads a patch's written top-level keys: add / replace only, JSON-pointer unescaped", () => {
    expect(
      patchWrittenTopLevelKeys([
        { op: 'add', path: '/Tags' },
        { op: 'replace', path: '/Config/Nested' },
        { op: 'remove', path: '/Gone' },
        { op: 'add', path: '/a~1b~0c' },
        { op: 'test', path: '/Never' },
        // RFC 6901: `~1` first, then `~0`, so `~01` is the text `~1`.
        { op: 'add', path: '/x~01y' },
      ])
    ).toEqual(['Tags', 'Config', 'a/b~c', 'x~1y']);
  });
});
