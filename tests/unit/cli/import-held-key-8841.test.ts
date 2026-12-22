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
import { dropHeldSuperseded } from '../../../src/deployment/superseded-resources.js';
import type { StackState } from '../../../src/types/state.js';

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
    ['a row that is not held', existing(false), 'AKIAHELDEXAMPLE', 'imported'],
    ['another key id', existing(true), 'AKIAOTHEREXAMPLE', 'imported'],
    ['a row not imported', existing(true), 'AKIAHELDEXAMPLE', 'skipped'],
  ])('imports %s', (_l, state, id, outcome) => {
    expect(() => build(state, id, outcome)).not.toThrow();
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
});

describe('cdkd import of an access key another stack keeps', () => {
  const heldBy = (stackName: string, keyId = 'AKIAHELDEXAMPLE'): StackState =>
    ({ ...existing(true), stackName, supersededResources: existing(true).supersededResources!.map((e) => ({ ...e, state: { ...e.state, physicalId: keyId } })) }) as StackState;
  const backend = (states: Record<string, StackState | Error | null>, regions: Record<string, string | undefined> = {}) => ({
    listStacks: vi.fn(async () => Object.keys(states).map((stackName) => ({ stackName, region: Object.hasOwn(regions, stackName) ? regions[stackName] : 'us-east-1' }))),
    getState: vi.fn(async (stackName: string) => {
      const s = states[stackName];
      if (s instanceof Error) throw s;
      return s === null || s === undefined ? null : { state: s, etag: '"e"' };
    }),
  });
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

  it('refuses when another state cannot be read (fail closed), naming it', async () => {
    const err = await run(backend({ A: new Error('AccessDenied'), C: heldBy('C', 'AKIAOTHER') }));
    expect(String(err)).toContain('could not read A (us-east-1)');
    expect((err as { code?: string }).code).toBe('IMPORT_HELD_ACCESS_KEY_UNVERIFIED');
  });

  it('refuses when the bucket listing fails', async () => {
    const b = backend({});
    b.listStacks.mockRejectedValue(new Error('SlowDown'));
    expect((await run(b) as { code?: string }).code).toBe('IMPORT_HELD_ACCESS_KEY_UNVERIFIED');
  });

  it.each([
    ['another key id', heldBy('A', 'AKIAOTHER'), row()],
    ['a key the other stack holds unheld', { ...heldBy('A'), supersededResources: existing(false).supersededResources }, row()],
  ])('imports %s', async (_l, a, rows) => {
    expect(await run(backend({ A: a as StackState }), rows)).toBeUndefined();
  });

  it("skips its own stack (checked against its loaded state) and legacy-layout records", async () => {
    const b = backend({ B: heldBy('B'), L: heldBy('L') }, { L: undefined });
    expect(await run(b)).toBeUndefined();
    expect(b.getState).not.toHaveBeenCalled();
  });

  it.each([
    ['no access key imported', row('AWS::SQS::Queue', 'https://q')],
    ['an access key not imported', row(KEY, 'AKIAHELDEXAMPLE', 'skipped')],
  ])('reads no other state for %s', async (_l, rows) => {
    const b = backend({ A: heldBy('A') });
    expect(await run(b, rows)).toBeUndefined();
    expect(b.listStacks).not.toHaveBeenCalled();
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
