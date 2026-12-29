/**
 * go-to-k/cdkd#9266: `cdkd orphan` / `cdkd state orphan --resource` left the orphaned resource's old
 * copies in `supersededResources`, so the next deploy deleted them.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const info = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => {
  const fns = { setLevel: vi.fn(), debug: vi.fn(), info, warn: vi.fn(), error: vi.fn(), child: () => fns };
  return { getLogger: () => fns };
});

import { rewriteResourceReferences } from '../../../src/analyzer/orphan-rewriter.js';
import { orphanPrintingBag, printReleasedOldCopies } from '../../../src/cli/commands/orphan.js';
import { boundPrintingBags } from '../../../src/deployment/resource-secrets-scope.js';
import { maskSecretsInText } from '../../../src/deployment/secret-redaction.js';
import { removeExportedStackRecord } from '../../../src/cli/commands/export/per-stack-plan.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type {
  ResourceState,
  StackState,
  SupersededResourceRecord,
} from '../../../src/types/state.js';

const registry = {
  getProvider: vi.fn(() => ({})),
  getProviderFor: vi.fn(() => ({ provider: {}, provisionedBy: 'sdk' })),
} as unknown as ProviderRegistry;

const TYPE = 'AWS::DynamoDB::Table';
const record = (physicalId: string, over: Partial<ResourceState> = {}): ResourceState => ({
  physicalId,
  resourceType: TYPE,
  properties: { TableName: physicalId },
  attributes: {},
  dependencies: [],
  ...over,
});
const oldCopy = (
  logicalId: string,
  physicalId: string,
  over: Partial<SupersededResourceRecord> = {}
): SupersededResourceRecord => ({
  logicalId,
  supersededAt: 1,
  state: record(physicalId),
  ...over,
});
const stateWith = (rows: unknown[] | undefined, over: Partial<StackState> = {}): StackState =>
  ({
    version: 19,
    stackName: 'S',
    region: 'us-east-1',
    resources: { Orders: record('orders-2'), Other: record('other-2') },
    outputs: {},
    lastModified: 0,
    ...(rows && { supersededResources: rows }),
    ...over,
  }) as StackState;

const HELD = { heldForCredentialReaders: { readers: [] } } as unknown as Partial<SupersededResourceRecord>;
const MALFORMED = { logicalId: 'Orders', state: { physicalId: '' } };

describe('orphaning a resource lets go of its old copies (#9266)', () => {
  // Every kind of row, for the orphaned resource and for one that stays.
  const kinds: Array<[string, Partial<SupersededResourceRecord>, boolean]> = [
    ['waiting for a deploy to succeed', {}, true],
    ['held for a consumer stack', { heldForConsumers: true }, true],
    ['with an UpdateReplacePolicy of Snapshot', { updateReplacePolicy: 'Snapshot' }, true],
    ['with a recorded data-loss consent', { forceDataDelete: true, skipFinalSnapshot: true }, true],
    ['a key held for credential readers', HELD, false],
  ];
  for (const [name, over, goes] of kinds) {
    it(`${goes ? 'releases' : 'keeps'} an old copy ${name}, and never another resource's`, async () => {
      const mine = oldCopy('Orders', 'orders-1', over);
      const others = oldCopy('Other', 'other-1', over);
      const state = stateWith([mine, others]);
      const result = await rewriteResourceReferences(state, ['Orders'], registry);
      expect(result.releasedOldCopies).toEqual(goes ? [mine] : []);
      expect(result.state.supersededResources).toEqual(goes ? [others] : [mine, others]);
      expect(state.supersededResources).toEqual([mine, others]);
    });
  }

  it('releases every stacked copy, drops the empty list, and leaves a malformed row alone', async () => {
    const rows = [oldCopy('Orders', 'orders-0'), oldCopy('Orders', 'orders-1')];
    const all = await rewriteResourceReferences(stateWith(rows), ['Orders'], registry);
    expect(all.releasedOldCopies).toEqual(rows);
    expect(all.state).not.toHaveProperty('supersededResources');

    const kept = await rewriteResourceReferences(stateWith([...rows, MALFORMED]), ['Orders'], registry);
    expect(kept.state.supersededResources).toEqual([MALFORMED]);
  });

  it('releases the old copy of an id whose own record an earlier orphan removed', async () => {
    const row = oldCopy('Gone', 'gone-1');
    const state = stateWith([row]);
    const result = await rewriteResourceReferences(state, ['Gone'], registry);
    expect(result.releasedOldCopies).toEqual([row]);
    expect(result.state.resources).toEqual(state.resources);
    expect(result.rewrites).toEqual([]);
    await expect(
      rewriteResourceReferences(stateWith([oldCopy('Gone', 'k', HELD)]), ['Gone'], registry)
    ).rejects.toThrow('not found');
  });

  it('a copy a record holds again is dropped without a word: it is not an old one', async () => {
    const result = await rewriteResourceReferences(
      stateWith([oldCopy('Orders', 'orders-2')]),
      ['Orders'],
      registry
    );
    expect(result.releasedOldCopies).toEqual([]);
    expect(result.state).not.toHaveProperty('supersededResources');
  });

  it('retires the highest name generation, so a re-added resource never asks for a kept name', async () => {
    const state = stateWith(
      [{ ...oldCopy('Orders', 'orders-3'), state: record('orders-3', { nameGeneration: 3 }) }],
      {
        stackInstanceId: 'i',
        resources: { Orders: record('orders-1', { nameGeneration: 1 }) },
      }
    );
    const result = await rewriteResourceReferences(state, ['Orders'], registry);
    expect(result.state.retiredNameGenerations).toEqual({ Orders: 3 });
  });
});

describe('printReleasedOldCopies', () => {
  beforeEach(() => info.mockClear());

  it('names each copy, with a credential in the physical id masked', () => {
    printReleasedOldCopies([
      oldCopy('Orders', 'orders-1'),
      {
        ...oldCopy('Key', 'x'),
        state: record('api1|da2-abcdefghijklmnop', { resourceType: 'AWS::AppSync::ApiKey' }),
      },
    ]);
    const lines = info.mock.calls.map((c) => String(c[0]));
    expect(lines[0]).toBe(
      '  An earlier deploy replaced Orders: its old copy orders-1 (AWS::DynamoDB::Table) ' +
        'stays in AWS, and cdkd will not delete it.'
    );
    expect(lines[1]).not.toContain('da2-abcdefghijklmnop');
  });

  // Both export paths, single-stack and nested, remove the record through this one function.
  const printOldCopiesLeftByExport = (state: StackState): Promise<void> =>
    removeExportedStackRecord(
      {
        deleteState: vi.fn(async () => undefined),
        releaseRegistryMarker: vi.fn(async () => 'released' as const),
        loadRetainedRecord: vi.fn(async () => null),
        saveRetainedResources: vi.fn(async () => undefined),
        ensureRetainedTombstone: vi.fn(async () => undefined),
      } as unknown as Parameters<typeof removeExportedStackRecord>[0],
      { removeStack: async () => ({ ok: true, heldIn: [] }) },
      'S',
      'us-east-1',
      state,
      { warn: vi.fn(), debug: vi.fn() }
    );

  it('an export names every old copy, one kept for its readers too, and nothing without any', async () => {
    await printOldCopiesLeftByExport(stateWith(undefined));
    expect(info).not.toHaveBeenCalled();
    await printOldCopiesLeftByExport(stateWith([oldCopy('Orders', 'orders-1'), oldCopy('K', 'k-1', HELD)]));
    const lines = info.mock.calls.map((c) => String(c[0])).join('\n');
    expect(lines).toContain('its old copy orders-1 (AWS::DynamoDB::Table) stays in AWS');
    expect(lines).toContain('its old copy k-1');
  });

  it('an export never calls a copy a record holds again an old one', async () => {
    await printOldCopiesLeftByExport(stateWith([oldCopy('Orders', 'orders-2'), oldCopy('X', 'other-2')]));
    expect(info).not.toHaveBeenCalled();
  });

  it('an export names a copy whose id only a record of another type has', async () => {
    const state = stateWith([oldCopy('Orders', 'orders-1')]);
    state.resources['Policy'] = record('orders-1', { resourceType: 'AWS::Test::Policy' });
    await printOldCopiesLeftByExport(state);
    expect(info.mock.calls.map((c) => String(c[0]))).toEqual([
      '  An earlier deploy replaced Orders: its old copy orders-1 (AWS::DynamoDB::Table) stays in AWS, ' +
        'and cdkd will not delete it. A current AWS::Test::Policy of this stack has the same physical ' +
        'id: deleting the old copy may remove it too.',
    ]);
  });

  it('an export binds the masking bag around its lines', async () => {
    const named = record('App-secret-name-9266-role', {
      resourceType: 'AWS::IAM::Role',
      properties: { RoleName: '{{resolve:secretsmanager:s:SecretString:n}}' },
    });
    const bags: number[] = [];
    info.mockImplementation(() => bags.push(boundPrintingBags().length));
    await printOldCopiesLeftByExport(stateWith([{ ...oldCopy('Orders', 'x'), state: named }]));
    info.mockReset();
    expect(bags).toEqual([1]);
  });

  it('masks a name an old copy took from a secret, as it does a current one', () => {
    const named = record('App-secret-name-9266-role', {
      resourceType: 'AWS::IAM::Role',
      properties: { RoleName: '{{resolve:secretsmanager:s:SecretString:n}}' },
    });
    const current = orphanPrintingBag(stateWith(undefined, { resources: { Orders: named } }));
    const old = orphanPrintingBag(stateWith([{ ...oldCopy('Orders', 'x'), state: named }]));
    const line = 'old copy App-secret-name-9266-role';
    expect(maskSecretsInText(line, current)).not.toContain('App-secret-name-9266-role');
    expect(maskSecretsInText(line, old)).not.toContain('App-secret-name-9266-role');
  });
});
