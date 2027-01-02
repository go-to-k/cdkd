/**
 * go-to-k/cdkd#10023: a member put by hand where the template holds an empty object is reported,
 * not named as left untouched by the plan, and taken back by `--revert`.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import { printRevertPlan } from '../../../src/cli/commands/drift.js';
import { compareDriftReadback } from '../../../src/cli/commands/drift/compare.js';
import type { DriftOutcome } from '../../../src/cli/commands/drift/outcome.js';
import { revertDriftedOutcome } from '../../../src/cli/commands/drift/revert-outcome.js';
import type { RevertDriftedOutcomeArgs, RevertTally } from '../../../src/cli/commands/drift/revert.js';
import { DriftSecretResolvers } from '../../../src/cli/commands/drift/secret-resolution.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const SUBSCRIPTION = 'AWS::SNS::Subscription';
const region = 'us-east-1';
const properties = { Protocol: 'sqs', Endpoint: 'e', TopicArn: 't', FilterPolicy: {} };
const aws = { ...properties, FilterPolicy: { kind: ['by-hand'], Version: '2008-10-17' } };

describe.each([
  ['no snapshot', undefined],
  ['a snapshot holding the declared value', properties],
  ['the snapshot of an ordinary deploy', { Protocol: 'sqs', Endpoint: 'e', TopicArn: 't' }],
])('%s', (_label, observedProperties) => {
  it('reports it, plans its removal and sends the empty object', async () => {
    const quiet = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const update = vi.fn<ResourceProvider['update']>(() =>
      Promise.resolve({ physicalId: 's', wasReplaced: false, attributes: {} })
    );
    const provider = {
      update,
      getDriftReadbackKeys: () => ['FilterPolicy'],
    } as unknown as ResourceProvider;
    const producerRegions = { regions: [], complete: true };
    const resource = {
      physicalId: 's',
      resourceType: SUBSCRIPTION,
      properties,
      ...(observedProperties && { observedProperties }),
      attributes: {},
      dependencies: [],
    } as unknown as ResourceState;
    const outcomes: DriftOutcome[] = [];
    await compareDriftReadback({
      region,
      resource,
      aws,
      provider,
      logicalId: 'Sub',
      outcomes,
      logger: quiet,
      producerRegions,
      secretResolvers: new DriftSecretResolvers(region),
      stackSecretNames: new Map(),
      printing: new Map(),
      secrets: new Map(),
      resolvePrincipalUniqueId: async () => undefined,
      readOnlyPathsLookup: Promise.resolve([]),
    } as unknown as Parameters<typeof compareDriftReadback>[0]);
    const outcome = outcomes[0]!;
    if (outcome.kind !== 'drifted') throw new Error(`expected drift, got ${outcome.kind}`);
    expect(outcome.changes.map(({ path }) => path).sort()).toEqual(
      expect.arrayContaining([expect.stringMatching(/^FilterPolicy/)])
    );

    const report = {
      stackName: 'S',
      region,
      outcomes: [outcome],
      producerRegions,
      etag: 'etag',
      migrationPending: false,
      warnings: [],
      state: { version: 7, stackName: 'S', region, resources: { Sub: resource }, outputs: {}, lastModified: 0 },
    } as unknown as RevertDriftedOutcomeArgs['report'];
    const chunks: string[] = [];
    printRevertPlan([report] as unknown as Parameters<typeof printRevertPlan>[0], {
      write: (chunk) => void chunks.push(chunk),
      stream: process.stdout,
    });
    expect(chunks.join('')).toContain('FilterPolicy');
    expect(chunks.join('')).not.toContain('untouched');

    const tally: RevertTally = {
      totalFailed: 0,
      totalSucceeded: 0,
      totalUnsupported: 0,
      totalUnresolvable: 0,
      totalSiblingRefused: 0,
      reverted: [],
    };
    await revertDriftedOutcome({
      logger: quiet,
      tally,
      outcome,
      stackTypes: new Set([SUBSCRIPTION]),
      report,
      scope: {
        registry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
      } as unknown as RevertDriftedOutcomeArgs['scope'],
      revertSecretResolvers: new DriftSecretResolvers(region),
      revertProducerRegions: producerRegions,
      narrowedByLogicalId: new Map(),
      reRecordedByLogicalId: new Map(),
      settledByRevert: new Map(),
      writeOnlyResend: [],
      writeOnlyLookupFailed: false,
      createOnlyDrift: [],
    } as unknown as RevertDriftedOutcomeArgs);
    expect(tally.totalSucceeded).toBe(1);
    expect((update.mock.calls[0]?.[3] as Record<string, unknown>)['FilterPolicy']).toEqual({});
  });
});
