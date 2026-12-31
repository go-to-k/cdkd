import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { fakeAttempts } from './fake-attempts.js';
import {
  applyTypeTags,
  explainRefusedUpdate,
  SERVICE_TAG_TYPES,
} from '../../../src/provisioning/cloud-control/service-tag-types.js';
import {
  isResourceDeadlineStop,
  withResourceDeadline,
} from '../../../src/deployment/resource-deadline.js';
import { IN_PLACE_TAG_TYPES } from '../../../src/provisioning/in-place-tag-types.js';
import { serviceTagClient } from '../../../src/provisioning/cloud-control/service-tags.js';
import { markTouchedKeysOnFailure } from '../../../src/provisioning/cloud-control/failed-update-marks.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control/shared.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

/** Every client this module opens, with the wire input of each call. */
const calls: Array<{ client: string; region: unknown; command: string; input: unknown }> = [];
const failing = new Set<string>();
let status: number | undefined;
let slow = 0;
const destroyed: string[] = [];
let tags: Map<string, string>;

type Sent = { constructor: { name: string }; input: Record<string, unknown> };
function fake(name: string) {
  return class {
    private readonly attempts = fakeAttempts();
    middlewareStack = this.attempts.middlewareStack;
    constructor(readonly config: { region: unknown }) {}
    send(command: Sent) {
      return this.attempts.attempt(async () => {
        if (slow) await new Promise((resolve) => setTimeout(resolve, slow));
        return this.answer(command);
      });
    }
    private answer(command: Sent): Promise<unknown> {
      const kind = command.constructor.name;
      calls.push({ client: name, region: this.config.region, command: kind, input: command.input });
      if (failing.has(kind)) {
        const $metadata = { httpStatusCode: status };
        return Promise.reject(Object.assign(new Error(`${kind} denied`), { $metadata }));
      }
      const set = command.input['tags'] ?? command.input['Tags'];
      if (kind === 'ListTagsForResourceCommand') {
        const held = Object.fromEntries(tags);
        return Promise.resolve({ Tags: name === 'detective' ? held : list(held) });
      }
      if (Array.isArray(set))
        for (const t of set) tags.set(t.key ?? t.Key, t.value ?? t.Value);
      else for (const [k, v] of Object.entries((set as object) ?? {})) tags.set(k, v as string);
      const gone = (command.input['tagKeys'] ?? command.input['TagKeys'] ?? []) as string[];
      for (const key of gone) tags.delete(key);
      return Promise.resolve({});
    }
    destroy() {
      destroyed.push(name);
    }
  };
}

vi.mock('@aws-sdk/client-acm', async (original) => ({
  ...(await original<object>()),
  ACMClient: fake('acm'),
}));
vi.mock('@aws-sdk/client-assurance', async (original) => ({
  ...(await original<object>()),
  AssuranceClient: fake('assurance'),
}));
vi.mock('@aws-sdk/client-cleanroomsml', async (original) => ({
  ...(await original<object>()),
  CleanRoomsMLClient: fake('cleanroomsml'),
}));
vi.mock('@aws-sdk/client-credentialbroker-control', async (original) => ({
  ...(await original<object>()),
  CredentialBrokerControlClient: fake('credentialbroker'),
}));
vi.mock('@aws-sdk/client-detective', async (original) => ({
  ...(await original<object>()),
  DetectiveClient: fake('detective'),
}));
vi.mock('@aws-sdk/client-global-accelerator', async (original) => ({
  ...(await original<object>()),
  GlobalAcceleratorClient: fake('globalaccelerator'),
}));
vi.mock('@aws-sdk/client-rtbfabric', async (original) => ({
  ...(await original<object>()),
  RTBFabricClient: fake('rtbfabric'),
}));
vi.mock('@aws-sdk/client-supplychain', async (original) => ({
  ...(await original<object>()),
  SupplyChainClient: fake('supplychain'),
}));

type Bag = Record<string, unknown>;
const ARN = 'arn:aws:service:eu-west-1:account:thing/1';
const SYSTEM = 'aws:cloudformation:stack-name';
const list = (bag: Record<string, string>) =>
  Object.entries(bag).map(([Key, Value]) => ({ Key, Value }));
const TAGS: JsonPatchOp = { op: 'add', path: '/Tags', value: [] };

function run(
  type: string,
  args: {
    previous?: Bag;
    desired?: Bag;
    patch?: JsonPatchOp[];
    context?: Parameters<typeof applyTypeTags>[1]['context'];
    id?: string;
    region?: string | undefined;
    /** The error of a read that fails. */
    unreadable?: string;
  } = {}
) {
  const shown = type === 'AWS::GlobalAccelerator::CrossAccountAttachment' ? {} : undefined;
  const read = () =>
    Promise.resolve(
      args.unreadable !== undefined ? undefined : { Tags: list(shown ?? Object.fromEntries(tags)) }
    );
  return applyTypeTags(type, {
    logicalId: 'R',
    physicalId: args.id ?? ARN,
    previous: args.previous ?? { Tags: list({ keep: '1', change: 'old', drop: 'x' }) },
    desired: args.desired ?? { Tags: list({ keep: '1', change: 'new', add: 'y' }) },
    patch: args.patch ?? [TAGS],
    context: args.context,
    unapplied: [],
    live: {
      read,
      readRequired: () =>
        args.unreadable === undefined ? read() : Promise.reject(new Error(args.unreadable)),
      failedWith: (text) => Promise.resolve(args.unreadable?.includes(text) === true),
      invalidate: () => undefined,
    },
    region: () => Promise.resolve('region' in args ? args.region : 'eu-west-1'),
    warn: () => undefined,
    sleep: () => Promise.resolve(),
  });
}

beforeEach(() => {
  tags = new Map(Object.entries({ keep: '1', change: 'old', drop: 'x', other: 'o', [SYSTEM]: 'S' }));
});
afterEach(() => {
  slow = 0;
  vi.restoreAllMocks();
  calls.length = 0;
  destroyed.length = 0;
  failing.clear();
  status = undefined;
});

describe('a tags-only update of a type Cloud Control cannot update (#8873)', () => {
  it('covers the measured types', () => {
    const own = [...SERVICE_TAG_TYPES.keys()].filter((type) => !IN_PLACE_TAG_TYPES.has(type));
    expect(own.sort()).toEqual([
      'AWS::Assurance::Environment',
      'AWS::CertificateManager::AcmeEndpoint',
      'AWS::CleanRoomsML::ConfiguredModelAlgorithmAssociation',
      'AWS::CredentialBroker::CredentialProvider',
      'AWS::Detective::Graph',
      'AWS::GlobalAccelerator::CrossAccountAttachment',
      'AWS::RTBFabric::InboundExternalLink',
      'AWS::RTBFabric::Link',
      'AWS::RTBFabric::OutboundExternalLink',
      'AWS::SCN::Dataset',
    ]);
  });

  const set = { change: 'new', add: 'y' };
  const lower = { resourceArn: ARN, tags: set };
  it.each<[string, string, unknown, unknown]>([
    [
      'AWS::Assurance::Environment',
      'assurance',
      { resourceArn: ARN, tags: Object.entries(set).map(([key, value]) => ({ key, value })) },
      { resourceArn: ARN, tagKeys: ['drop'] },
    ],
    [
      'AWS::CertificateManager::AcmeEndpoint',
      'acm',
      { ResourceArn: ARN, Tags: list(set) },
      { ResourceArn: ARN, TagKeys: ['drop'] },
    ],
    [
      'AWS::CleanRoomsML::ConfiguredModelAlgorithmAssociation',
      'cleanroomsml',
      lower,
      { resourceArn: ARN, tagKeys: ['drop'] },
    ],
    [
      'AWS::CredentialBroker::CredentialProvider',
      'credentialbroker',
      lower,
      { resourceArn: ARN, tagKeys: ['drop'] },
    ],
    [
      'AWS::Detective::Graph',
      'detective',
      { ResourceArn: ARN, Tags: set },
      { ResourceArn: ARN, TagKeys: ['drop'] },
    ],
    [
      'AWS::GlobalAccelerator::CrossAccountAttachment',
      'globalaccelerator',
      { ResourceArn: ARN, Tags: list(set) },
      { ResourceArn: ARN, TagKeys: ['drop'] },
    ],
    ...['InboundExternalLink', 'Link', 'OutboundExternalLink'].map((kind): [string, string, unknown, unknown] => [
      `AWS::RTBFabric::${kind}`,
      'rtbfabric',
      lower,
      { resourceArn: ARN, tagKeys: ['drop'] },
    ]),
    ['AWS::SCN::Dataset', 'supplychain', lower, { resourceArn: ARN, tagKeys: ['drop'] }],
  ])('%s: sends only the difference, in the region the service answers in', async (type, client, tag, untag) => {
    const result = await run(type);
    expect(result).toMatchObject({ sent: true });
    expect(result).not.toHaveProperty('rest');
    // Global Accelerator's control plane is in us-west-2 for every stack region.
    const region = client === 'globalaccelerator' ? 'us-west-2' : 'eu-west-1';
    expect(calls.every((call) => call.region === region)).toBe(true);
    expect(calls.filter((call) => !call.command.startsWith('List'))).toEqual([
      { client, region, command: 'TagResourceCommand', input: tag },
      { client, region, command: 'UntagResourceCommand', input: untag },
    ]);
    expect(Object.fromEntries(tags)).toEqual({ keep: '1', ...set, other: 'o', [SYSTEM]: 'S' });
    expect(new Set(destroyed)).toEqual(new Set([client]));
    expect(destroyed).toHaveLength(['detective', 'globalaccelerator'].includes(client) ? 3 : 1);
  });
});

describe('a Detective graph Cloud Control cannot read outside an AWS Organization (#8999)', () => {
  const GRAPH = 'AWS::Detective::Graph';
  // As measured: the read handler's error, with no schema-validation prefix.
  const FAILED =
    'AWS::Detective::Graph Handler returned status FAILED: ERROR when describing the organization ' +
    'configuration for Graph g [AWSOrganizationsNotInUseException (Service: AmazonDetective)]';

  it('changes and removes tags by the service, and reports no recorded value as the model', async () => {
    const previous = { AutoEnableMembers: false, Tags: list({ keep: '1', change: 'old', drop: 'x' }) };
    const result = await run(GRAPH, { previous, unreadable: FAILED });
    expect(result).toMatchObject({ sent: true, model: { Arn: ARN } });
    expect(result).not.toHaveProperty('model.AutoEnableMembers');
    expect(Object.fromEntries(tags)).toEqual({
      ...{ keep: '1', change: 'new', add: 'y', other: 'o', [SYSTEM]: 'S' },
    });
    await run(GRAPH, { previous: { Tags: list({ keep: '1' }) }, desired: {}, unreadable: FAILED });
    expect([...tags.keys()].sort()).toEqual(['add', SYSTEM, 'change', 'other']);
  });

  it('leaves a change of AutoEnableMembers to Cloud Control', async () => {
    const patch: JsonPatchOp[] = [TAGS, { op: 'add', path: '/AutoEnableMembers', value: true }];
    expect(await run(GRAPH, { patch, unreadable: FAILED })).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('refuses any other failed read, and any failed read of another type', async () => {
    const named = 'AccessDenied for role/AWSOrganizationsNotInUseExceptionReader';
    for (const unreadable of ['AccessDenied', named])
      await expect(run(GRAPH, { unreadable })).rejects.toThrow('AccessDenied');
    await expect(run('AWS::SCN::Dataset', { unreadable: FAILED })).rejects.toThrow(FAILED);
    expect(calls).toEqual([]);
  });

  it('tells its failed update apart: nothing was changed, and what can be', async () => {
    const error = new CloudControlOperationFailedError(FAILED, GRAPH, 'R', ARN, 'InvalidRequest', 'UPDATE');
    const markUnsettled = vi.fn();
    const ops = [{ op: 'add', path: '/AutoEnableMembers' }];
    await expect(
      markTouchedKeysOnFailure(Promise.reject(error), ops, { markUnsettled })
    ).rejects.toBe(error);
    expect(markUnsettled).not.toHaveBeenCalled();
    const { message } = explainRefusedUpdate(GRAPH, error) as Error;
    expect(message).toContain('cdkd can change its Tags');
    expect(message).toContain('the account must be in an AWS Organization');
    expect(message).not.toContain('replace the resource');
  });

  it.each([
    ['only the tags', ['Tags'], 0],
    ['another property too', ['Tags', 'AutoEnableMembers'], 1],
  ])('confirms unsettled tags from the service when the read fails: %s', async (_, names, left) => {
    const { confirmedUpdate } = await import(
      '../../../src/provisioning/cloud-control/late-apply-settle.js'
    );
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const desired = { AutoEnableMembers: true, Tags: list(Object.fromEntries(tags)) };
      const sink = { debug: () => undefined, info: () => undefined, warn: () => undefined };
      const result = await confirmedUpdate(
        {
          readCcResourceModel: () => Promise.resolve(undefined),
          sleep: (ms) => Promise.resolve(void vi.setSystemTime(Date.now() + ms)),
        },
        {
          logicalId: 'R',
          resourceType: GRAPH,
          physicalId: ARN,
          desired,
          previous: desired,
          context: { unsettledProperties: new Set(names) },
          log: { ...sink, error: () => undefined },
        },
        () => Promise.resolve({ physicalId: ARN, wasReplaced: false })
      );
      expect(result.leftUnsettled?.length ?? 0).toBe(left === 0 ? 0 : names.length);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('what reaches the service', () => {
  const PROVIDER = 'AWS::CredentialBroker::CredentialProvider';
  const input = { op: 'add' as const, path: '/ProviderConfigurationInput', value: {} };
  const bags = (before: unknown, after: unknown) => ({
    previous: { ProviderConfigurationInput: before, Tags: list({ change: 'old' }) },
    desired: { ProviderConfigurationInput: after, Tags: list({ change: 'new' }) },
  });

  it('leaves an update without a tag change, or with another change, to Cloud Control', async () => {
    expect(await run(PROVIDER, { patch: [input] })).toBeUndefined();
    expect(await run('AWS::Test::Other')).toBeUndefined();
    const both = { ...bags({ a: '1' }, { a: '2' }), patch: [TAGS, input] };
    expect(await run(PROVIDER, both)).toBeUndefined();
    const removed: JsonPatchOp = { op: 'remove', path: '/Description' };
    expect(await run(PROVIDER, { patch: [TAGS, removed] })).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('changes the tags beside a secret reference it does not send', async () => {
    const reference = '{{resolve:secretsmanager:s}}';
    const maskSecrets = (text: string) => text.replaceAll('hunter22', reference);
    const context = { maskSecrets, changedProperties: new Set(['Tags']) };
    const same = { ...bags({ a: reference }, { a: 'hunter22' }), patch: [TAGS, input], context };
    expect(await run(PROVIDER, same)).toMatchObject({
      sent: true,
      leftOut: ['ProviderConfigurationInput'],
    });
    expect(JSON.stringify(calls)).not.toContain('hunter22');
    expect(calls.map((c) => c.command)).toEqual(['TagResourceCommand']);
  });

  it.each([
    ['another secret', '{{resolve:secretsmanager:other}}', 'hunter22'],
    ['text around the reference', '{{resolve:secretsmanager:s}}', 'Bearer hunter22'],
  ])('does not take a secret moved to %s for unchanged', async (_, recorded, value) => {
    const maskSecrets = (text: string) =>
      text.replaceAll('hunter22', '{{resolve:secretsmanager:s}}');
    const moved = { ...bags({ a: recorded }, { a: value }), patch: [TAGS, input] };
    const changedProperties = new Set(['Tags', 'ProviderConfigurationInput']);
    expect(await run(PROVIDER, { ...moved, context: { maskSecrets, changedProperties } })).toBe(
      undefined
    );
    // Without the engine's list nothing proves the reference is the same one.
    expect(await run(PROVIDER, { ...moved, context: { maskSecrets } })).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it.each([
    ['may have applied', undefined, 1],
    ['may have applied', 500, 1],
    ['refused', 403, 0],
  ])('a tag call AWS %s (status %s) records the added keys %s time(s)', async (_, code, times) => {
    failing.add('TagResourceCommand');
    status = code;
    const markAttempted = vi.fn();
    await expect(run(PROVIDER, { context: { markAttempted } })).rejects.toThrow('denied');
    expect(markAttempted).toHaveBeenCalledTimes(times);
  });

  /** The real SDK retry, which reports only its last attempt. */
  async function realTagger(left: unknown[], wait = 0) {
    const { ACMClient, TagResourceCommand } =
      await vi.importActual<typeof import('@aws-sdk/client-acm')>('@aws-sdk/client-acm');
    const client = new ACMClient({
      region: 'us-east-1',
      ...(left.length === 0 && { endpoint: 'invalid' }),
      credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
      requestHandler: {
        handle: async () => {
          if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
          const next = left.shift();
          if (typeof next === 'number')
            return { response: { statusCode: next, headers: {}, body: Readable.from(['{}']) } };
          const named = next === 'CredentialsProviderError' ? { name: next } : { code: next };
          throw Object.assign(new Error('failed'), named);
        },
      },
    });
    const input = { ResourceArn: 'arn:aws:acm:us-east-1:123456789012:acme-endpoint/a', Tags: [] };
    return serviceTagClient(client, {
      tag: () => client.send(new TagResourceCommand(input)),
      untag: () => Promise.resolve(),
    });
  }

  it.each<[unknown[], boolean]>([
    [['ENOTFOUND', 'ENOTFOUND', 'ENOTFOUND'], false],
    [['ECONNRESET', 'ENOTFOUND', 'ENOTFOUND'], true],
    [['ECONNRESET', 400], true],
    [[500, 400], true],
    [[429, 400], false],
    [[400], false],
    [['CredentialsProviderError'], false],
    // An endpoint that cannot be parsed fails before the first attempt.
    [[], false],
  ])('attempts that end in %j may have set a tag: %s', async (outcomes, maySet) => {
    const left = [...outcomes];
    const tagger = await realTagger(left);
    await expect(tagger.tag({ a: '1' })).rejects.toThrow();
    expect(left).toEqual([]);
    expect(tagger.maySet()).toBe(maySet);
  });

  /** Runs `step` under a `--resource-timeout` it crosses, and waits for what it does after that. */
  async function pastDeadline(
    step: () => Promise<unknown>,
    atTimeout: () => void = () => undefined
  ): Promise<unknown> {
    let inner: Promise<unknown> = Promise.resolve();
    const timedOut = withResourceDeadline(() => (inner = step()), {
      warnAfterMs: 5,
      timeoutMs: 20,
      onTimeout: () => new Error('timed out'),
    });
    await expect(timedOut).rejects.toThrow('timed out');
    atTimeout();
    return inner.then(
      () => undefined,
      (error: unknown) => error
    );
  }

  it('removes no tag once the resource timed out while tags were added', async () => {
    slow = 60;
    const markAttempted = vi.fn();
    // The engine saves the marks when the timeout is reported, before the call ends.
    const error = await pastDeadline(
      () => run(PROVIDER, { context: { markAttempted } }),
      () => expect(markAttempted).toHaveBeenCalledWith('Tags', ['add'])
    );
    expect(isResourceDeadlineStop(error)).toBe(true);
    expect(calls.map((call) => call.command)).toEqual(['TagResourceCommand']);
    expect(destroyed).toHaveLength(1);
  });

  it('records nothing at the timeout while the SDK waits after an attempt that never connected', async () => {
    const tagger = await realTagger(['ENOTFOUND', 'ENOTFOUND', 'ENOTFOUND']);
    const seen: boolean[] = [];
    // The SDK waits up to 100 ms before the second attempt.
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    await pastDeadline(() => tagger.tag({ a: '1' }), () => seen.push(tagger.maySet()));
    expect(seen).toEqual([false]);
  });

  it('lets the SDK send no second attempt once the resource timed out', async () => {
    const left = ['ECONNRESET', 400];
    const tagger = await realTagger(left, 60);
    const error = await pastDeadline(() => tagger.tag({ a: '1' }));
    expect(isResourceDeadlineStop(error)).toBe(true);
    expect(left).toEqual([400]);
    expect(tagger.maySet()).toBe(true);
  });

  it('restores the tags beside a secret a rollback resolved on both sides', async () => {
    const same = { ...bags({ a: 'hunter22' }, { a: 'hunter22' }), patch: [TAGS, input] };
    expect(await run(PROVIDER, { ...same, context: { replayingState: true } })).toBeDefined();
  });

  it.each([PROVIDER, 'AWS::SCN::Dataset'])(
    '%s: a property an earlier update left unsettled is sent again, not skipped by the tag step',
    async (type) => {
      const marks = new Set(['Tags', 'ProviderConfigurationInput']);
      const marked = { ...bags({ a: 'x' }, { a: 'x' }), patch: [TAGS, input] };
      const context = {
        unsettledProperties: marks,
        changedProperties: marks,
      };
      expect(await run(type, { ...marked, context })).toBeUndefined();
      expect(calls).toEqual([]);
    }
  );

  it('refuses an unknown region', async () => {
    await expect(run(PROVIDER, { region: undefined })).rejects.toThrow('Cannot identify');
    expect(calls).toEqual([]);
  });

  it('leaves a property an earlier failure left unsettled to Cloud Control', async () => {
    const context = { unsettledProperties: new Set(['ProviderConfigurationInput']) };
    const same = { ...bags({ a: '1' }, { a: '1' }), patch: [TAGS, input], context };
    expect(await run(PROVIDER, same)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('refuses an identifier that is not an ARN', async () => {
    await expect(run(PROVIDER, { id: 'name' })).rejects.toThrow('Cannot identify');
    expect(calls).toEqual([]);
  });

  it('marks the tags and the added keys when the second call fails, and rolls back', async () => {
    failing.add('UntagResourceCommand');
    const markUnsettled = vi.fn();
    const markAttempted = vi.fn();
    const context = { markUnsettled, markAttempted };
    await expect(run(PROVIDER, { context })).rejects.toThrow('UntagResourceCommand denied');
    expect(markUnsettled).toHaveBeenCalledWith('Tags');
    expect(markAttempted).toHaveBeenCalledWith('Tags', ['add']);
    failing.clear();
    await run(PROVIDER, {
      previous: { Tags: list({ keep: '1', change: 'old', drop: 'x', add: 'y' }) },
      desired: { Tags: list({ keep: '1', change: 'old', drop: 'x' }) },
      context: { unsettledProperties: new Set(['Tags']), replayingState: true },
    });
    expect(Object.fromEntries(tags)).toEqual({
      ...{ keep: '1', change: 'old', drop: 'x', other: 'o', [SYSTEM]: 'S' },
    });
  });
});

describe('a type whose other properties Cloud Control updates (#8876)', () => {
  const TYPE = 'AWS::GlobalAccelerator::CrossAccountAttachment';
  const name: JsonPatchOp = { op: 'add', path: '/Name', value: 'new' };
  const bags = {
    previous: { Name: 'old', Tags: list({ change: 'old', drop: 'x' }) },
    desired: { Name: 'new', Tags: list({ change: 'new' }) },
  };

  const writes = () => calls.map((c) => c.command).filter((c) => !c.startsWith('List'));

  it('hands back the patch without the tags, and changes them only after it', async () => {
    const result = await run(TYPE, { ...bags, patch: [TAGS, name] });
    expect(result).toMatchObject({ sent: false, rest: { patch: [name] } });
    expect(calls).toEqual([]);
    expect(await result?.rest?.finish()).toMatchObject({ sent: true });
    expect(writes()).toEqual(['TagResourceCommand', 'UntagResourceCommand']);
  });

  it('removes a tag an earlier failed update added, though Cloud Control does not show it', async () => {
    tags.set('attempted', 'y');
    const context = {
      unsettledProperties: new Set(['Tags']),
      unsettledItems: new Map([['Tags', new Set(['attempted'])]]),
    };
    await run(TYPE, { ...bags, patch: [TAGS], context });
    expect([...tags.keys()].sort()).toEqual([SYSTEM, 'change', 'keep', 'other']);
  });

  it('leaves an update without a tag change to Cloud Control', async () => {
    const same = { ...bags, desired: { ...bags.desired, Tags: bags.previous.Tags } };
    expect(await run(TYPE, { ...same, patch: [name] })).toBeUndefined();
    expect(calls).toEqual([]);
  });

});

describe('a refused update', () => {
  const sync = (message: string) =>
    Object.assign(new Error(message), { name: 'ValidationException' });
  const handler = (type: string, message: string, code = 'InvalidRequest') =>
    new CloudControlOperationFailedError(message, type, 'R', ARN, code, 'UPDATE');
  const text = (type: string, error: unknown) => (explainRefusedUpdate(type, error) as Error).message;
  const SCHEMA = 'Schema violations found: [#: required key [CertificateAuthority] not found]';

  it.each([
    ['AWS::Assurance::Environment', '#/DomainPrefix: failed validation constraint', 'environment'],
    [
      'AWS::CleanRoomsML::ConfiguredModelAlgorithmAssociation',
      '#/P/FilesToExport: expected minimum item count: 1',
      'association',
    ],
    ['AWS::SCN::Dataset', '#/Schema/PrimaryKeys: expected minimum item count: 1', 'dataset'],
    ...['InboundExternalLink', 'OutboundExternalLink'].map((kind) => [
      `AWS::RTBFabric::${kind}`,
      '#/LinkAttributes/ResponderErrorMasking: expected minimum item count: 1',
      'external link',
    ]),
  ])('%s: says what can be changed', (type, detail, noun) => {
    const refused = text(type, sync(`Model validation failed (${detail})`));
    expect(refused).toContain('did not change the resource. cdkd can change its Tags');
    expect(refused).toContain(`changes nothing else on this ${noun}`);
  });

  it.each(['InboundExternalLink', 'OutboundExternalLink'])(
    'explains what the handler of an %s refuses once the empty list is out',
    (kind) => {
      const type = `AWS::RTBFabric::${kind}`;
      const refused = text(type, handler(type, `Only tags can be updated for ${kind} resource type.`));
      expect(refused).toContain('changes nothing else on this external link');
    }
  );

  it('explains the refusal the handler reports, and marks nothing it touched', async () => {
    const type = 'AWS::CertificateManager::AcmeEndpoint';
    expect(text(type, handler(type, SCHEMA))).toContain('cdkd can change its Tags');
    const markUnsettled = vi.fn();
    const fail = (error: Error) =>
      markTouchedKeysOnFailure(Promise.reject(error), [{ op: 'add', path: '/Contact' }], {
        markUnsettled,
      }).catch(() => undefined);
    await fail(handler(type, SCHEMA));
    expect(markUnsettled).not.toHaveBeenCalled();
    await fail(handler(type, 'Contact is not valid'));
    await fail(handler('AWS::Test::Other', SCHEMA));
    expect(markUnsettled.mock.calls).toEqual([['Contact'], ['Contact']]);
  });

  it('tells how to change the tags of a SageMaker app', () => {
    const error = sync('Model validation failed (#/ResourceSpec/SageMakerImageArn: pattern)');
    expect(text('AWS::SageMaker::App', error)).toContain('remove the app from the template');
  });

  it("keeps other types, other failures and refusals of the template's own values", () => {
    for (const [type, error] of [
      ['AWS::Test::Other', sync(`Model validation failed (${SCHEMA})`)],
      ['AWS::SCN::Dataset', sync('Model validation failed (#/Description: maximum length)')],
      ['AWS::SCN::Dataset', handler('AWS::SCN::Dataset', 'Rate exceeded', 'Throttling')],
    ] as const) {
      const before = error.message;
      expect(text(type, error)).toBe(before);
    }
  });
});
