/**
 * go-to-k/cdkd#8841: `cdkd import` never turns an access key the stack keeps for readers into a
 * current record (which a later delete could take); it refuses before anything is written.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vite-plus/test';
import { refuseImportOfKeysHeldElsewhere } from '../../../src/cli/commands/import/held-key-elsewhere.js';
import { buildStackState } from '../../../src/cli/commands/import/stack-state.js';
import { TemplateParser } from '../../../src/analyzer/template-parser.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import {
  dropHeldSuperseded,
  isSupersededHeldBySameType,
  supersededHolderOf,
} from '../../../src/deployment/superseded-resources.js';
import type { StackState } from '../../../src/types/state.js';
import {
  accessKeyDeleteRefusal,
  recordStackAccessKeys,
  withStackAccessKeys,
} from '../../../src/deployment/stack-access-keys.js';

const KEY = 'AWS::IAM::AccessKey';
const template = {
  Resources: { Key: { Type: KEY, Properties: { UserName: 'u' } } },
} as unknown as CloudFormationTemplate;
const existing = (held: boolean): StackState =>
  ({
    version: 19,
    stackName: 'S',
    region: 'us-east-1',
    resources: {},
    outputs: {},
    lastModified: 0,
    supersededResources: [
      {
        logicalId: 'Key',
        supersededAt: 1,
        state: { physicalId: 'AKIAHELDEXAMPLE', resourceType: KEY, properties: { UserName: 'u' } },
        ...(held && { heldForCredentialReaders: { holders: [] } }),
      },
    ],
  }) as unknown as StackState;
const build = (state: StackState, physicalId = 'AKIAHELDEXAMPLE', outcome = 'imported') =>
  buildStackState(
    'S',
    'us-east-1',
    [{ logicalId: 'Key', resourceType: KEY, outcome: outcome as never, physicalId }],
    new TemplateParser(),
    template,
    state,
    true
  );

describe('cdkd import of a kept access key', () => {
  it('refuses, naming the IAM command, non-retryably', () => {
    let error: unknown;
    try {
      build(existing(true));
    } catch (e) {
      error = e;
    }
    expect(String(error)).toContain('Not importing Key');
    expect(String(error)).toContain('aws iam delete-access-key --user-name u --access-key-id AKIAHELDEXAMPLE');
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it.each([
    ['another key id', existing(true), 'AKIAOTHEREXAMPLE', 'imported'],
    ['a row not imported', existing(true), 'AKIAHELDEXAMPLE', 'skipped'],
  ])('imports %s', (_l, state, id, outcome) => {
    expect(() => build(state, id, outcome)).not.toThrow();
  });

  it("refuses a key a replaced copy records, which that copy's cleanup would delete", () => {
    expect(() => build(existing(false))).toThrow(/already recorded by Key of this stack/);
  });

  it('refuses a key another logical id of the merged state records, imported or already there', () => {
    const template = {
      Resources: { A: { Type: KEY, Properties: {} }, B: { Type: KEY, Properties: {} } },
    } as unknown as CloudFormationTemplate;
    const row = (logicalId: string) =>
      ({ logicalId, resourceType: KEY, outcome: 'imported' as never, physicalId: 'AKIADUPEXAMPLE' });
    const state = (resources: Record<string, unknown>, orphans?: unknown[]) =>
      ({ version: 19, stackName: 'S', region: 'us-east-1', resources, outputs: {}, lastModified: 0, ...(orphans && { orphans }) }) as unknown as StackState;
    const record = { physicalId: 'AKIADUPEXAMPLE', resourceType: KEY, properties: {} };
    const parser = new TemplateParser();
    // Two rows of one import.
    expect(() => buildStackState('S', 'us-east-1', [row('A'), row('B')], parser, template, null, false)).toThrow(/already recorded by/);
    // A selective import beside a record already there, and beside another id's rollback orphan.
    expect(() => buildStackState('S', 'us-east-1', [row('B')], parser, template, state({ A: record }), true)).toThrow(/already recorded by A/);
    expect(() => buildStackState('S', 'us-east-1', [row('B')], parser, template, state({}, [{ logicalId: 'A', orphanedAt: 0, state: record }]), true)).toThrow(/already recorded by A/);
    // Its own orphan, or its own record, is the same resource taken back.
    expect(() => buildStackState('S', 'us-east-1', [row('A')], parser, template, state({ A: record }, [{ logicalId: 'A', orphanedAt: 0, state: record }]), true)).not.toThrow();
  });

  it('importing its own orphan moves the record: the orphan row goes, a different key of that id stays', () => {
    const row = { logicalId: 'A', resourceType: KEY, outcome: 'imported' as never, physicalId: 'AKIADUPEXAMPLE' };
    const own = { logicalId: 'A', orphanedAt: 0, state: { physicalId: 'AKIADUPEXAMPLE', resourceType: KEY, properties: {} } };
    const other = { logicalId: 'B', orphanedAt: 0, state: { physicalId: 'q', resourceType: 'AWS::SQS::Queue', properties: {} } };
    const built = buildStackState('S', 'us-east-1', [row], new TemplateParser(), template,
      ({ version: 19, stackName: 'S', region: 'us-east-1', resources: {}, outputs: {}, lastModified: 0, orphans: [own, other] }) as unknown as StackState, true);
    expect(built.orphans).toEqual([other]);
    // The imported record is then the only holder, so the stack's own destroy may delete it.
    expect(
      withStackAccessKeys(true, () => {
        recordStackAccessKeys(built);
        return accessKeyDeleteRefusal('AKIADUPEXAMPLE', 'u', 'A');
      })
    ).toBeUndefined();
    const sameIdOtherType = { ...own, state: { ...own.state, resourceType: 'AWS::SSM::Parameter' } };
    const kept = buildStackState('S', 'us-east-1', [row], new TemplateParser(), template,
      ({ version: 19, stackName: 'S', region: 'us-east-1', resources: {}, outputs: {}, lastModified: 0, orphans: [sameIdOtherType] }) as unknown as StackState, true);
    expect(kept.orphans).toEqual([sameIdOtherType]);
    // Any other type's own orphan stays, as on main.
    const queue = { logicalId: 'Q', orphanedAt: 0, state: { physicalId: 'q', resourceType: 'AWS::SQS::Queue', properties: {} } };
    const queueRow = { logicalId: 'Q', resourceType: 'AWS::SQS::Queue', outcome: 'imported' as never, physicalId: 'q' };
    const queueKept = buildStackState('S', 'us-east-1', [queueRow], new TemplateParser(), template,
      ({ version: 19, stackName: 'S', region: 'us-east-1', resources: {}, outputs: {}, lastModified: 0, orphans: [queue] }) as unknown as StackState, true);
    expect(queueKept.orphans).toEqual([queue]);
  });

  it('imports another type whose physical id equals a held key id', () => {
    expect(() =>
      buildStackState(
        'S',
        'us-east-1',
        [{ logicalId: 'Key', resourceType: 'AWS::SSM::Parameter', outcome: 'imported' as never, physicalId: 'AKIAHELDEXAMPLE' }],
        new TemplateParser(),
        { Resources: { Key: { Type: 'AWS::SSM::Parameter', Properties: {} } } } as unknown as CloudFormationTemplate,
        existing(true),
        true
      )
    ).not.toThrow();
  });

  it('refuses a held row however incomplete the rest of its record is', () => {
    const state = existing(true);
    (state.supersededResources![0]!.state as { properties: unknown }).properties = null;
    expect(() => build(state)).toThrow(/Not importing Key/);
  });

  it('every writer dropping same-id rows keeps a held one: only IAM or a destroy drops it', () => {
    for (const held of [true, false]) {
      const state = existing(held);
      const host = { supersededResources: state.supersededResources };
      dropHeldSuperseded(host, {
        Key: { physicalId: 'AKIAHELDEXAMPLE', resourceType: KEY, properties: {} } as never,
      });
      expect(host.supersededResources?.length ?? 0).toBe(held ? 1 : 0);
    }
  });

  it('a record sharing a held row\'s id, of any type, never counts as its holder', () => {
    for (const resourceType of [KEY, 'AWS::SSM::Parameter']) {
      const resources = { Other: { physicalId: 'AKIAHELDEXAMPLE', resourceType, properties: {} } } as never;
      for (const held of [true, false]) {
        const entry = existing(held).supersededResources![0]!;
        expect(supersededHolderOf(entry, resources) === undefined).toBe(held);
        if (resourceType === KEY) expect(isSupersededHeldBySameType(entry, resources)).toBe(!held);
      }
    }
  });
});

describe('cdkd import of an access key another stack records', () => {
  const heldBy = (stackName: string, keyId = 'AKIAHELDEXAMPLE'): StackState =>
    ({ ...existing(true), stackName, supersededResources: existing(true).supersededResources!.map((e) => ({ ...e, state: { ...e.state, physicalId: keyId } })) }) as StackState;
  const currentIn = (stackName: string): StackState =>
    ({ ...existing(false), stackName, supersededResources: [], resources: { OldKey: { physicalId: 'AKIAHELDEXAMPLE', resourceType: KEY, properties: {} } } }) as unknown as StackState;
  type States = Record<string, StackState | Error | null>;
  /** A bucket of `cdkd` states plus states under other prefixes (`team/dev` nests); keyed by state key. */
  const backend = (states: States, regions: Record<string, string | undefined> = {}, others: Record<string, States> = {}) => {
    const objects = new Map<string, StackState | Error | null>();
    const put = (prefix: string, st: States) => {
      for (const [stackName, state] of Object.entries(st)) {
        const region = Object.hasOwn(regions, stackName) && prefix === 'cdkd' ? regions[stackName] : 'us-east-1';
        objects.set(region === undefined ? `${prefix}/${stackName}/state.json` : `${prefix}/${stackName}/${region}/state.json`, state);
      }
    };
    put('cdkd', states);
    for (const [prefix, st] of Object.entries(others)) put(prefix, st);
    return {
      config: { prefix: 'cdkd' },
      listRawKeys: vi.fn(async (_p: string) => [...objects.keys(), 'cdkd/A/us-east-1/lock.json']),
      getRawObject: vi.fn(async (key: string) => {
        const st = objects.get(key);
        if (st instanceof Error) throw st;
        return st === null || st === undefined ? null : JSON.stringify(st);
      }),
    };
  };
  const row = (resourceType = KEY, physicalId = 'AKIAHELDEXAMPLE', outcome = 'imported') =>
    [{ logicalId: 'Rescue', resourceType, outcome: outcome as never, physicalId }];
  const run = async (b: ReturnType<typeof backend>, rows = row()) => {
    try {
      await refuseImportOfKeysHeldElsewhere(b as never, rows, { stackName: 'B', region: 'us-east-1' });
      return undefined;
    } catch (e) {
      return e as Error;
    }
  };

  it('refuses a key another stack keeps for readers, naming the stack, before anything is written', async () => {
    const err = await run(backend({ A: heldBy('A'), B: null }));
    expect(String(err)).toContain('Not importing Rescue');
    expect(String(err)).toContain('kept by stack A (us-east-1)');
    expect(String(err)).toContain('aws iam delete-access-key --user-name u --access-key-id AKIAHELDEXAMPLE');
    expect((err as { code?: string }).code).toBe('IMPORT_HELD_ACCESS_KEY');
    expect(isMarkedNonRetryable(err)).toBe(true);
  });

  it("reads the importing stack's own retained.json: an export moved its held key there", async () => {
    const files: Record<string, unknown> = {
      'cdkd/B/us-east-1/retained.json': {
        retainedVersion: 1,
        resources: [{ logicalId: 'K', resourceType: KEY, physicalId: 'AKIAHELDEXAMPLE', heldForCredentialReaders: true }],
      },
    };
    const b = backend({});
    b.listRawKeys.mockImplementation(async () => Object.keys(files));
    b.getRawObject.mockImplementation(async (k: string) => JSON.stringify(files[k]));
    expect(String(await run(b))).toContain('for resources that may still read it');
    files['cdkd/B/us-east-1/retained.json'] = {
      retainedVersion: 1,
      resources: [{ logicalId: 'K', resourceType: KEY, physicalId: 'AKIAHELDEXAMPLE' }],
    };
    expect(await run(b)).toBeUndefined();
  });

  it("reads the importing stack's own journal: a rotation a reader started keeps its key until the rollback records it", async () => {
    const op = (readerStarted: boolean) => ({
      logicalId: 'Key',
      changeType: 'UPDATE',
      resourceType: KEY,
      physicalId: 'AKIAHELDEXAMPLE',
      readersPresent: true,
      readerStarted,
      ...(readerStarted && { startedReaders: ['Fn'], rotationHoldDecided: true }),
      previousState: { physicalId: 'AKIAPRIOREXAMPLE', resourceType: KEY, properties: {} },
    });
    const journal = (readerStarted: boolean) => ({
      journalVersion: 1,
      stackName: 'B',
      region: 'us-east-1',
      segments: [{ timestamp: 1, reason: 'auto-rollback-started', initialDeploy: false, operations: [op(readerStarted)] }],
    });
    const files: Record<string, unknown> = { 'cdkd/B/us-east-1/rollback-journal.json': journal(true) };
    const b = backend({});
    b.listRawKeys.mockImplementation(async () => Object.keys(files));
    b.getRawObject.mockImplementation(async (k: string) => JSON.stringify(files[k]));
    expect(String(await run(b))).toContain('for resources that may still read it');
    files['cdkd/B/us-east-1/rollback-journal.json'] = journal(false);
    expect(await run(b)).toBeUndefined();
  });

  it("imports a key a destroy kept in retained.json, but refuses one kept for readers, another journal's Retain op, and another state's rollback orphan", async () => {
    const files: Record<string, unknown> = {
      'cdkd/A/us-east-1/state.json': { ...currentIn('A'), resources: {} },
      'cdkd/C/us-east-1/retained.json': { retainedVersion: 1, resources: [{ logicalId: 'K', resourceType: KEY, physicalId: 'AKIAHELDEXAMPLE' }] },
    };
    const b = backend({});
    b.listRawKeys.mockImplementation(async () => Object.keys(files));
    b.getRawObject.mockImplementation(async (k: string) => JSON.stringify(files[k]));
    expect(await run(b)).toBeUndefined();

    files['cdkd/C/us-east-1/retained.json'] = {
      retainedVersion: 1,
      resources: [{ logicalId: 'K', resourceType: KEY, physicalId: 'AKIAHELDEXAMPLE', heldForCredentialReaders: true }],
    };
    expect(String(await run(b))).toContain('for resources that may still read it');

    delete files['cdkd/C/us-east-1/retained.json'];
    files['cdkd/D/us-east-1/rollback-journal.json'] = {
      journalVersion: 1,
      segments: [
        {
          timestamp: 1,
          reason: 'no-rollback-failure',
          initialDeploy: false,
          operations: [],
          failedOperations: [{ logicalId: 'K', changeType: 'CREATE', resourceType: KEY, physicalId: 'AKIAHELDEXAMPLE', deletionPolicy: 'Retain', physicalIdRecoveredFromError: false }],
        },
      ],
    };
    const fromJournal = await run(b);
    expect(String(fromJournal)).toContain('a failed create in the rollback journal of stack D');
    expect((fromJournal as { code?: string }).code).toBe('IMPORT_HELD_ACCESS_KEY');

    const orphaned = { ...currentIn('A'), resources: {}, orphans: [{ logicalId: 'OldKey', state: { physicalId: 'AKIAHELDEXAMPLE', resourceType: KEY, properties: {} } }] };
    const err = await run(backend({ A: orphaned as unknown as StackState }));
    expect(String(err)).toContain('Not importing Rescue');
    expect(String(err)).toContain('left in AWS under a Retain policy');
    expect((err as { code?: string }).code).toBe('IMPORT_HELD_ACCESS_KEY');
  });

  it.each([
    ['as its current record', currentIn('A'), 'is OldKey of stack A (us-east-1)'],
    ['as a replaced copy it deletes next', { ...heldBy('A'), supersededResources: existing(false).supersededResources }, 'is a replaced copy stack A (us-east-1) deletes'],
  ])('refuses a key another stack records %s', async (_l, a, text) => {
    const err = await run(backend({ A: a as StackState }));
    expect(String(err)).toContain(text);
    expect((err as { code?: string }).code).toBe('IMPORT_HELD_ACCESS_KEY');
  });

  it.each(['other', 'team/dev', 'team/'])(
    'refuses a key a stack under state prefix %s records, the same stack name included',
    async (prefix) => {
      const err = await run(backend({}, {}, { [prefix]: { B: currentIn('B') } }));
      expect(String(err)).toContain(`of stack B (us-east-1) under state prefix ${prefix}`);
      expect(String(err)).toContain("cdkd state orphan '<stack>' --resource '<logical-id>'");
    }
  );

  it('refuses when another state cannot be read (fail closed), naming it and how to inspect it', async () => {
    const err = await run(backend({ A: new Error('AccessDenied'), C: heldBy('C', 'AKIAOTHER') }, {}, { other: { D: new Error('SlowDown') } }));
    expect(String(err)).toContain('could not read the state of A (us-east-1), D (us-east-1, state prefix other)');
    expect(String(err)).toContain("cdkd state show '<stack>' --stack-region '<region>'");
    expect((err as { code?: string }).code).toBe('IMPORT_HELD_ACCESS_KEY_UNVERIFIED');
  });

  it('refuses when the bucket listing fails', async () => {
    const b = backend({});
    b.listRawKeys.mockRejectedValue(new Error('SlowDown'));
    const err = await run(b);
    expect((err as { code?: string }).code).toBe('IMPORT_HELD_ACCESS_KEY_UNVERIFIED');
    expect(String(err)).toContain('could not read the state bucket listing');
  });

  it('imports a key no other record names', async () => {
    expect(await run(backend({ A: heldBy('A', 'AKIAOTHER') }, {}, { other: { E: heldBy('E', 'AKIAOTHER') } }))).toBeUndefined();
  });

  it('skips only its own stack (checked against its loaded state); a legacy-layout record counts', async () => {
    const b = backend({ B: heldBy('B') });
    expect(await run(b)).toBeUndefined();
    expect(b.getRawObject).not.toHaveBeenCalled();
    const err = await run(backend({ L: currentIn('L') }, { L: undefined }));
    expect(String(err)).toContain('is OldKey of stack L (legacy layout)');
  });

  it.each([
    ['no access key imported', row('AWS::SQS::Queue', 'https://q')],
    ['an access key not imported', row(KEY, 'AKIAHELDEXAMPLE', 'skipped')],
  ])('reads no other state for %s', async (_l, rows) => {
    const b = backend({ A: heldBy('A') });
    expect(await run(b, rows)).toBeUndefined();
    expect(b.listRawKeys).not.toHaveBeenCalled();
  });

  it('the import command runs the check before it builds the state it writes, for the stack and each nested child', () => {
    const src = readFileSync(new URL('../../../src/cli/commands/import/locked-import.ts', import.meta.url), 'utf8');
    const nested = readFileSync(new URL('../../../src/cli/commands/import/nested.ts', import.meta.url), 'utf8');
    // Every build of a state to write is preceded, since the previous build, by the check.
    const before = (text: string, check: string, build: string) => {
      const parts = text.split(build);
      expect(parts.length).toBeGreaterThan(1);
      for (const segment of parts.slice(0, -1)) expect(segment).toContain(check);
    };
    before(src, 'refuseImportOfKeysHeldElsewhere(stateBackend, rows', 'stackState = assembleStackState();');
    before(nested, 'refuseImportOfKeysHeldElsewhere(stateBackend, rows', 'const childStackState = buildStackState(');
  });
});
