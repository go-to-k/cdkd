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
import { reconcileImportedProperties } from '../../../src/cli/commands/import/pending-changes.js';
import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';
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
  mode?: 'reconcile-with-aws' | ReadonlySet<string>;
  refused?: string[];
  noRead?: boolean;
  unknownPaths?: string[];
  unknownPathsThrow?: boolean;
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
        ...(args.unknownPaths && { getDriftUnknownPaths: () => args.unknownPaths! }),
        ...(args.unknownPathsThrow && {
          getDriftUnknownPaths: () => {
            throw new Error('boom');
          },
        }),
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

  it('records a top-level key AWS does not report as absent, so the next deploy adds it', async () => {
    const { state, log } = await capture({
      resources: { Queue: record({ VisibilityTimeout: 45, RedriveAllowPolicy: { a: 1 } }) },
      read: () => ({ VisibilityTimeout: 45 }),
    });
    expect(state.resources['Queue']!.properties).toEqual({ VisibilityTimeout: 45 });
    expect(log.text()).toContain('Queue (RedriveAllowPolicy)');
  });

  it("records AWS's container where only a member the template declares is missing from AWS", async () => {
    const { state } = await capture({
      resources: { Queue: record({ Config: { Kept: 'a', Extra: 'w' } }) },
      read: () => ({ Config: { Kept: 'a' } }),
    });
    expect(state.resources['Queue']!.properties).toEqual({ Config: { Kept: 'a' } });
  });

  it("leaves a path the provider declares unreadable (getDriftUnknownPaths) alone", async () => {
    const { state, log } = await capture({
      resources: { Queue: record({ Code: { ZipFile: 'x' }, VisibilityTimeout: 45 }) },
      read: () => ({ VisibilityTimeout: 45 }),
      unknownPaths: ['Code'],
    });
    expect(state.resources['Queue']!.properties).toEqual({
      Code: { ZipFile: 'x' },
      VisibilityTimeout: 45,
    });
    expect(log.info).not.toHaveBeenCalled();
  });

  it('a key the next diff would REPLACE the resource for is WARNED by name and left at the template value', async () => {
    const { state, log } = await capture({
      resources: { Queue: record({ FifoQueue: true, VisibilityTimeout: 45 }) },
      read: () => ({ FifoQueue: false, VisibilityTimeout: 30 }),
    });
    expect(state.resources['Queue']!.properties).toEqual({
      FifoQueue: true,
      VisibilityTimeout: 30,
    });
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(String(log.warn.mock.calls[0]![0])).toContain(
      'FifoQueue (applying it would replace the resource)'
    );
    expect(String(log.warn.mock.calls[0]![0])).toContain("'cdkd deploy' will not apply it");
  });

  it('a NESTED create-only path: a sibling member difference is recorded, the path itself is not', async () => {
    createOnly.paths = [['Config', 'Immutable']];
    const sibling = await capture({
      resources: { Res: record({ Config: { Immutable: 'a', Mutable: 1 } }, { resourceType: 'AWS::Test::Thing' }) },
      read: () => ({ Config: { Immutable: 'a', Mutable: 2 } }),
    });
    expect(sibling.state.resources['Res']!.properties).toEqual({
      Config: { Immutable: 'a', Mutable: 2 },
    });
    const immutable = await capture({
      resources: { Res: record({ Config: { Immutable: 'a', Mutable: 1 } }, { resourceType: 'AWS::Test::Thing' }) },
      read: () => ({ Config: { Immutable: 'b', Mutable: 1 } }),
    });
    expect(immutable.state.resources['Res']!.properties).toEqual({
      Config: { Immutable: 'a', Mutable: 1 },
    });
    expect(immutable.log.text()).toContain('Config (applying it would replace the resource)');
  });

  it('an empty Glue connection name does not hide a difference beside it (#9017)', async () => {
    createOnly.paths = [['ConnectionInput', 'Name']];
    const { state } = await capture({
      resources: {
        Conn: record(
          { ConnectionInput: { Name: '', Description: 't' } },
          { resourceType: 'AWS::Glue::Connection' }
        ),
      },
      read: () => ({ ConnectionInput: { Name: 'live-name', Description: 'live' } }),
    });
    expect(state.resources['Conn']!.properties).toEqual({ ConnectionInput: { Description: 'live' } });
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

  it('Tags: an untagged resource (no Tags in the read) records none, so the deploy adds the template tags', async () => {
    const { state, log } = await capture({
      resources: { Queue: record({ Tags: [{ Key: 'team', Value: 'a' }] }) },
      read: () => ({ VisibilityTimeout: 30 }),
    });
    expect(state.resources['Queue']!.properties['Tags']).toEqual([]);
    expect(log.text()).toContain('Queue (Tags)');
  });

  it('Tags the comparison leaves out (unreadable / write-only) are never recorded empty', async () => {
    const { state, log } = await capture({
      resources: { Queue: record({ Tags: [{ Key: 'team', Value: 'a' }] }) },
      read: () => ({ VisibilityTimeout: 30 }),
      unknownPaths: ['Tags'],
    });
    expect(state.resources['Queue']!.properties['Tags']).toEqual([{ Key: 'team', Value: 'a' }]);
    expect(log.info).not.toHaveBeenCalled();
  });

  it('Tags in the map shape merge the same way', async () => {
    const { state } = await capture({
      resources: { Param: record({ Tags: { team: 'a', env: 'prod' } }) },
      read: () => ({ Tags: { team: 'b', cost: 'x' } }),
    });
    expect(state.resources['Param']!.properties['Tags']).toEqual({ team: 'b' });
  });

  it('Tags in a shape cdkd cannot merge are WARNED and kept', async () => {
    const { state, log } = await capture({
      resources: { Queue: record({ Tags: 'not-a-tag-list' }) },
      read: () => ({ Tags: [{ Key: 'team', Value: 'a' }] }),
    });
    expect(state.resources['Queue']!.properties['Tags']).toBe('not-a-tag-list');
    expect(log.text()).toContain('Tags (tags in a shape cdkd cannot merge)');
  });

  it('Tags holding a secret on either side are WARNED and kept', async () => {
    const { state, log } = await capture({
      resources: { Queue: record({ Tags: [{ Key: 'owner', Value: 'declared' }] }) },
      read: () => ({ Tags: [{ Key: 'owner', Value: '***' }] }),
    });
    expect(state.resources['Queue']!.properties['Tags']).toEqual([
      { Key: 'owner', Value: 'declared' },
    ]);
    expect(log.text()).toContain('Tags (holds a secret or dynamic reference)');
  });

  it('a template secret the comparison skipped is named as not compared, by key only', async () => {
    const { state, log } = await capture({
      resources: {
        Db: record({ Password: '{{resolve:secretsmanager:s:SecretString:p}}', Port: 1 }),
      },
      read: () => ({ Password: 'live-plaintext', Port: 1 }),
    });
    expect(state.resources['Db']!.properties).toEqual({
      Password: '{{resolve:secretsmanager:s:SecretString:p}}',
      Port: 1,
    });
    expect(log.text()).toContain("Password holds a secret, so 'cdkd import' did not compare it");
    expect(log.text()).not.toContain('differs from the template');
    expect(log.text()).not.toContain('live-plaintext');
  });

  it('a throw inside the comparison names the resource as uncompared and leaves its properties', async () => {
    const { state, log } = await capture({
      resources: { Queue: record({ VisibilityTimeout: 45 }) },
      read: () => ({ VisibilityTimeout: 30 }),
      unknownPathsThrow: true,
    });
    expect(state.resources['Queue']!.properties).toEqual({ VisibilityTimeout: 45 });
    expect(state.resources['Queue']!.observedProperties).toEqual({ VisibilityTimeout: 30 });
    expect(log.text()).toContain('could not be compared with AWS: Queue');
  });

  it('a custom resource with no readback is not named as uncompared', async () => {
    const { log } = await capture({
      resources: { Cr: record({ ServiceToken: 'arn' }, { resourceType: 'Custom::Thing' }) },
      read: () => undefined,
      noRead: true,
    });
    expect(log.warn).not.toHaveBeenCalled();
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

  it("a migration's id set: an id outside it (deployed properties) keeps them; its baseline takes the deployed value (#8654)", async () => {
    const { state, log } = await capture({
      resources: { Queue: record({ VisibilityTimeout: 45 }) },
      read: () => ({ VisibilityTimeout: 30 }),
      mode: new Set(),
    });
    expect(state.resources['Queue']!.properties).toEqual({ VisibilityTimeout: 45 });
    expect(state.resources['Queue']!.observedProperties).toEqual({ VisibilityTimeout: 45 });
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(String(log.info.mock.calls[0]![0])).toContain('Queue (VisibilityTimeout)');
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("a migration's id set: only the named rebuilt ids are reconciled", async () => {
    const { state } = await capture({
      resources: {
        Kept: record({ VisibilityTimeout: 45 }),
        Deployed: record({ VisibilityTimeout: 45 }),
      },
      read: () => ({ VisibilityTimeout: 30 }),
      mode: new Set(['Kept']),
    });
    expect(state.resources['Kept']!.properties).toEqual({ VisibilityTimeout: 30 });
    expect(state.resources['Deployed']!.properties).toEqual({ VisibilityTimeout: 45 });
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

describe('reconcileImportedProperties secret coordinates, against an UNMASKED baseline (#8212)', () => {
  it.each([
    ['noEchoLeaves', { noEchoLeaves: [['Nested', 'Pw']] }],
    ['derivedSecretLeaves', { derivedSecretLeaves: [['Nested', 'Pw']] }],
    ['observedMaskedLeaves', { observedMaskedLeaves: [['Nested', 'Pw']] }],
    ['maskedPropertyInputFingerprints', { maskedPropertyInputFingerprints: { Nested: 'x' } }],
  ])('a %s coordinate under the key refuses it', async (_l, extra) => {
    const outcome = await reconcileImportedProperties({
      logicalId: 'Res',
      resource: record({ Nested: { Pw: 'declared' } }, extra as Partial<ResourceState>),
      provider: {} as never,
      observed: { Nested: { Pw: 'live' } },
    });
    expect(outcome.recorded).toEqual([]);
    expect(outcome.unrecorded).toEqual([{ key: 'Nested', reason: 'secret' }]);
    expect(outcome.properties).toEqual({ Nested: { Pw: 'declared' } });
  });

  it('negative control: no coordinate records the live value', async () => {
    const outcome = await reconcileImportedProperties({
      logicalId: 'Res',
      resource: record({ Nested: { Pw: 'declared' } }),
      provider: {} as never,
      observed: { Nested: { Pw: 'live' } },
    });
    expect(outcome.recorded).toEqual(['Nested']);
  });
});

describe('reconcileImportedProperties on an SDK-routed record with a write-only list path (go-to-k/cdkd#8428)', () => {
  const oidc = (extra: Record<string, unknown>) => [
    { Type: 'authenticate-oidc', Order: 1, AuthenticateOidcConfig: { ClientId: 'c', ...extra } },
  ];
  const listener = (secret: string): ResourceState =>
    record(
      { Port: 443, DefaultActions: oidc({ ClientSecret: secret }) },
      { resourceType: 'AWS::ElasticLoadBalancingV2::Listener', provisionedBy: 'sdk' }
    );

  it("keeps the template's DefaultActions: its provider declares the client secret unreadable", async () => {
    const outcome = await reconcileImportedProperties({
      logicalId: 'Listener',
      resource: listener('literal-secret'),
      provider: new ELBv2Provider(),
      observed: { Port: 443, DefaultActions: oidc({}) },
    });
    expect(outcome.recorded).toEqual([]);
    expect(outcome.properties).toEqual({ Port: 443, DefaultActions: oidc({ ClientSecret: 'literal-secret' }) });
  });

  it('negative control: another member of the action still records the live list', async () => {
    const outcome = await reconcileImportedProperties({
      logicalId: 'Listener',
      resource: listener('literal-secret'),
      provider: new ELBv2Provider(),
      observed: { Port: 443, DefaultActions: [{ ...oidc({})[0]!, Order: 2 }] },
    });
    expect(outcome.recorded).toEqual(['DefaultActions']);
  });
});

describe('reconcileImportedProperties of a nested name the template does not declare (go-to-k/cdkd#9017)', () => {
  const reconcile = (declared: Record<string, unknown>, observed: Record<string, unknown>) =>
    reconcileImportedProperties({
      logicalId: 'Table',
      resource: record(declared, { resourceType: 'AWS::Glue::Table', physicalId: 'db|t-abc' }),
      provider: {} as never,
      observed,
    });
  const live = { DatabaseName: 'db', TableInput: { Name: 't-abc', Description: 'live' } };

  it('records the other live members without the name', async () => {
    const outcome = await reconcile(
      { DatabaseName: 'db', TableInput: { Description: 'template' } },
      live
    );
    expect(outcome.recorded).toEqual(['TableInput']);
    expect(outcome.properties['TableInput']).toEqual({ Description: 'live' });
  });

  it('keeps a declared name', async () => {
    const outcome = await reconcile(
      { DatabaseName: 'db', TableInput: { Name: 't-abc', Description: 'template' } },
      live
    );
    expect(outcome.properties['TableInput']).toEqual({ Name: 't-abc', Description: 'live' });
  });
});

describe('cdkd import keeps the template value for a key its read could not read (go-to-k/cdkd#9359)', () => {
  async function importWith(noteUnread: boolean | string) {
    const state: StackState = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      stackName: 'App',
      region: 'us-east-1',
      resources: {
        Queue: record({ VisibilityTimeout: 45, DelaySeconds: 5, Tags: [{ Key: 'k', Value: 'v' }] }),
      },
      outputs: {},
      lastModified: 0,
    };
    const provider = {
      readCurrentState: async (
        _id: string,
        _logicalId: string,
        _type: string,
        _properties: unknown,
        context?: { unreadKeys?: Set<string> }
      ) => {
        if (noteUnread) {
          context?.unreadKeys?.add(noteUnread === true ? 'VisibilityTimeout' : noteUnread);
        }
        return { VisibilityTimeout: 0, DelaySeconds: 0, Tags: [] };
      },
    };
    const registry = { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) };
    const log = logger();
    await captureObservedForImportedResources(
      state,
      registry as unknown as Parameters<typeof captureObservedForImportedResources>[1],
      log as unknown as Parameters<typeof captureObservedForImportedResources>[2],
      new ObservedBaselineRefusals(new Set()),
      new Set(['Queue']),
      'reconcile-with-aws'
    );
    return { properties: state.resources['Queue']!.properties, log };
  }

  it('records the template value and warns by key', async () => {
    const { properties, log } = await importWith(true);
    expect(properties).toMatchObject({ VisibilityTimeout: 45, DelaySeconds: 0 });
    expect(log.text()).toContain('cdkd could not read VisibilityTimeout from AWS');
    expect(log.text()).not.toMatch(/\b(0|45)\b/);
  });

  it('negative control: a key the read answered records the AWS value', async () => {
    const { properties } = await importWith(false);
    expect(properties).toMatchObject({ VisibilityTimeout: 0, DelaySeconds: 0 });
  });

  it('keeps the declared tags when the tag read failed, and warns', async () => {
    const { properties, log } = await importWith('Tags');
    expect(properties?.['Tags']).toEqual([{ Key: 'k', Value: 'v' }]);
    expect(log.text()).toContain('cdkd could not read Tags from AWS');
  });
});
