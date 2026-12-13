/**
 * go-to-k/cdkd#8212: an imported record's `properties` claim no value AWS does
 * not hold. `captureObservedForImportedResources` compares each record the
 * import REBUILT from the template against the baseline it just read, under
 * `cdkd drift`'s comparison, and records AWS's value for a differing key, so
 * the next `cdkd diff` shows the template's change and `cdkd deploy` applies
 * it. The command wiring (selective, auto and `--migrate-from-cloudformation`)
 * is fenced in `import.test.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const createOnly = vi.hoisted(() => ({ paths: [] as string[][] }));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: vi.fn(async () => createOnly.paths),
}));

import {
  captureObservedForImportedResources,
  ObservedBaselineRefusals,
} from '../../../src/cli/commands/import.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const QUEUE = 'AWS::SQS::Queue';

function record(
  properties: Record<string, unknown>,
  extra: Partial<ResourceState> = {}
): ResourceState {
  return {
    physicalId: 'https://sqs.us-east-1.amazonaws.com/123456789012/q',
    resourceType: QUEUE,
    properties,
    attributes: {},
    dependencies: [],
    ...extra,
  };
}

function logger(): {
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  debug: ReturnType<typeof vi.fn>;
  text: () => string;
} {
  const info = vi.fn();
  const warn = vi.fn();
  const debug = vi.fn();
  return {
    info,
    warn,
    debug,
    text: () => [...info.mock.calls, ...warn.mock.calls].map((c) => String(c[0])).join('\n'),
  };
}

async function capture(args: {
  resources: Record<string, ResourceState>;
  read: (logicalId: string) => unknown;
  rebuilt?: string[];
  mode?: 'reconcile-with-aws' | 'properties-already-applied';
  refused?: string[];
  noRead?: boolean;
}): Promise<{ state: StackState; log: ReturnType<typeof logger> }> {
  const state: StackState = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'App',
    region: 'us-east-1',
    resources: args.resources,
    outputs: {},
    lastModified: 0,
  };
  const provider = args.noRead
    ? {}
    : {
        readCurrentState: async (_id: string, logicalId: string) =>
          structuredClone(args.read(logicalId)),
      };
  const registry = { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) };
  const log = logger();
  await captureObservedForImportedResources(
    state,
    registry as unknown as Parameters<typeof captureObservedForImportedResources>[1],
    log as unknown as Parameters<typeof captureObservedForImportedResources>[2],
    new ObservedBaselineRefusals(new Set(args.refused ?? [])),
    new Set(args.rebuilt ?? Object.keys(args.resources)),
    args.mode ?? 'reconcile-with-aws'
  );
  return { state, log };
}

beforeEach(() => {
  createOnly.paths = [['QueueName'], ['FifoQueue']];
});

describe('cdkd import records AWS value for a property the template changes (#8212)', () => {
  it("records AWS's value for a differing key, keeps the rest, and names it by key only", async () => {
    const { state, log } = await capture({
      resources: { Queue: record({ VisibilityTimeout: 45, MessageRetentionPeriod: 345600 }) },
      read: () => ({ VisibilityTimeout: 30, MessageRetentionPeriod: 345600 }),
    });
    expect(state.resources['Queue']!.properties).toEqual({
      VisibilityTimeout: 30,
      MessageRetentionPeriod: 345600,
    });
    // The baseline is AWS's, as before.
    expect(state.resources['Queue']!.observedProperties).toEqual({
      VisibilityTimeout: 30,
      MessageRetentionPeriod: 345600,
    });
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.text()).toContain('Queue (VisibilityTimeout)');
    expect(log.text()).toContain("'cdkd deploy' applies it");
    // Never a value.
    expect(log.text()).not.toMatch(/\b(30|45)\b/);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('changes nothing and reports nothing when AWS holds the template values', async () => {
    const { state, log } = await capture({
      resources: { Queue: record({ VisibilityTimeout: 45 }) },
      read: () => ({ VisibilityTimeout: 45, DelaySeconds: 0 }),
    });
    expect(state.resources['Queue']!.properties).toEqual({ VisibilityTimeout: 45 });
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('leaves a key AWS does not report (write-only, unread) alone', async () => {
    const { state, log } = await capture({
      resources: { Queue: record({ VisibilityTimeout: 45, RedriveAllowPolicy: { a: 1 } }) },
      read: () => ({ VisibilityTimeout: 45 }),
    });
    expect(state.resources['Queue']!.properties).toEqual({
      VisibilityTimeout: 45,
      RedriveAllowPolicy: { a: 1 },
    });
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('a key whose only difference is a member AWS does not report is left alone', async () => {
    const { state } = await capture({
      resources: { Queue: record({ Config: { Kept: 'a', WriteOnly: 'w' } }) },
      read: () => ({ Config: { Kept: 'a' } }),
    });
    expect(state.resources['Queue']!.properties).toEqual({
      Config: { Kept: 'a', WriteOnly: 'w' },
    });
  });

  it('a create-only key is WARNED by name and left at the template value (no replacement)', async () => {
    const { state, log } = await capture({
      resources: { Queue: record({ FifoQueue: true, VisibilityTimeout: 45 }) },
      read: () => ({ FifoQueue: false, VisibilityTimeout: 30 }),
    });
    expect(state.resources['Queue']!.properties).toEqual({
      FifoQueue: true,
      VisibilityTimeout: 30,
    });
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(String(log.warn.mock.calls[0]![0])).toContain('FifoQueue (create-only');
    expect(String(log.warn.mock.calls[0]![0])).toContain("'cdkd deploy' will not apply it");
  });

  it.each([
    [
      'a dynamic reference beside a differing member',
      { Conn: { Password: '{{resolve:secretsmanager:s:SecretString:p}}', Host: 'declared' } },
      { Conn: { Password: 'other-plaintext', Host: 'other' } },
      {},
    ],
    ['a mask in the template value', { Secret: '***' }, { Secret: 'other' }, {}],
    ['a mask in the redacted baseline', { Secret: 'declared' }, { Secret: '***' }, {}],
    [
      'a NoEcho position under the key',
      { Nested: { Pw: 'declared' } },
      { Nested: { Pw: 'other' } },
      { noEchoLeaves: [['Nested', 'Pw']] },
    ],
    [
      'a masked-property fingerprint for the key',
      { Nested: 'declared' },
      { Nested: 'other' },
      { maskedPropertyFingerprints: { Nested: 'sha256:00' } },
    ],
  ])('%s: never recorded, WARNED by key without a value', async (_l, declared, live, extra) => {
    const { state, log } = await capture({
      resources: { Queue: record(structuredClone(declared), extra as Partial<ResourceState>) },
      read: () => live,
    });
    expect(state.resources['Queue']!.properties).toEqual(declared);
    expect(log.info).not.toHaveBeenCalled();
    const warned = log.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('holds a secret or dynamic reference');
    expect(warned).not.toContain('other');
    expect(warned).not.toContain('declared');
  });

  it('merges Tags: an extra AWS tag is no difference; a missing or changed template tag is recorded at AWS value', async () => {
    const tags = [
      { Key: 'team', Value: 'a' },
      { Key: 'env', Value: 'prod' },
    ];
    const extraOnly = await capture({
      resources: { Queue: record({ Tags: structuredClone(tags) }) },
      read: () => ({ Tags: [...tags, { Key: 'cost', Value: 'x' }] }),
    });
    expect(extraOnly.state.resources['Queue']!.properties['Tags']).toEqual(tags);
    expect(extraOnly.log.info).not.toHaveBeenCalled();

    const changed = await capture({
      resources: { Queue: record({ Tags: structuredClone(tags) }) },
      read: () => ({ Tags: [{ Key: 'team', Value: 'b' }, { Key: 'cost', Value: 'x' }] }),
    });
    // `team` at AWS's value, `env` (absent in AWS) left out, `cost` never named.
    expect(changed.state.resources['Queue']!.properties['Tags']).toEqual([
      { Key: 'team', Value: 'b' },
    ]);
    expect(changed.log.text()).toContain('Queue (Tags)');
  });

  it('a record this run did NOT rebuild (preserved by a selective merge) is never touched', async () => {
    const { state, log } = await capture({
      resources: {
        Queue: record({ VisibilityTimeout: 45 }),
        Kept: record({ VisibilityTimeout: 45 }),
      },
      read: () => ({ VisibilityTimeout: 30 }),
      rebuilt: ['Queue'],
    });
    expect(state.resources['Queue']!.properties).toEqual({ VisibilityTimeout: 30 });
    expect(state.resources['Kept']!.properties).toEqual({ VisibilityTimeout: 45 });
    expect(log.text()).not.toContain('Kept');
  });

  it("'properties-already-applied' (a migration's deployed properties) records the template bag unchanged and reports nothing", async () => {
    const { state, log } = await capture({
      resources: { Queue: record({ VisibilityTimeout: 45 }) },
      read: () => ({ VisibilityTimeout: 30 }),
      mode: 'properties-already-applied',
    });
    expect(state.resources['Queue']!.properties).toEqual({ VisibilityTimeout: 45 });
    expect(state.resources['Queue']!.observedProperties).toEqual({ VisibilityTimeout: 30 });
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it.each([
    ['no readCurrentState', { noRead: true }],
    ['a read that throws', { read: () => { throw new Error('AccessDenied'); } }],
    ['a read that returns nothing', { read: () => undefined }],
    ['a refused baseline', { refused: ['Queue'] }],
  ])('%s: the resource is named once as not compared', async (_l, over) => {
    const { state, log } = await capture({
      resources: { Queue: record({ VisibilityTimeout: 45 }) },
      read: () => ({ VisibilityTimeout: 30 }),
      ...(over as object),
    });
    expect(state.resources['Queue']!.properties).toEqual({ VisibilityTimeout: 45 });
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(String(log.warn.mock.calls[0]![0])).toContain('could not be compared with AWS: Queue');
  });
});
