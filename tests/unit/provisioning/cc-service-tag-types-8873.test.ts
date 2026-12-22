import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  applyTypeTags,
  explainRefusedUpdate,
  SERVICE_TAG_TYPES,
} from '../../../src/provisioning/cloud-control/service-tag-types.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

/** Every client this module opens, with the wire input of each call. */
const calls: Array<{ client: string; region: unknown; command: string; input: unknown }> = [];
const failing = new Set<string>();
const destroyed: string[] = [];
let tags: Map<string, string>;

function fake(name: string) {
  return class {
    constructor(readonly config: { region: unknown }) {}
    send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      const kind = command.constructor.name;
      calls.push({ client: name, region: this.config.region, command: kind, input: command.input });
      if (failing.has(kind)) return Promise.reject(new Error(`${kind} denied`));
      const set = command.input['tags'] ?? command.input['Tags'];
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
    changes?: JsonPatchOp[];
    context?: Parameters<typeof applyTypeTags>[1]['context'];
    id?: string;
  } = {}
) {
  const read = () => Promise.resolve({ Tags: list(Object.fromEntries(tags)) });
  return applyTypeTags(type, {
    logicalId: 'R',
    physicalId: args.id ?? ARN,
    previous: args.previous ?? { Tags: list({ keep: '1', change: 'old', drop: 'x' }) },
    desired: args.desired ?? { Tags: list({ keep: '1', change: 'new', add: 'y' }) },
    changes: args.changes ?? [TAGS],
    context: args.context,
    unapplied: [],
    live: { read, readRequired: read, invalidate: () => undefined },
    region: () => Promise.resolve('eu-west-1'),
    warn: () => undefined,
  });
}

beforeEach(() => {
  tags = new Map(Object.entries({ keep: '1', change: 'old', drop: 'x', other: 'o', [SYSTEM]: 'S' }));
});
afterEach(() => {
  calls.length = 0;
  destroyed.length = 0;
  failing.clear();
});

describe('a tags-only update of a type Cloud Control cannot update (#8873)', () => {
  it('covers the measured types', () => {
    expect([...SERVICE_TAG_TYPES.keys()].sort()).toEqual([
      'AWS::Assurance::Environment',
      'AWS::CertificateManager::AcmeEndpoint',
      'AWS::CleanRoomsML::ConfiguredModelAlgorithmAssociation',
      'AWS::CredentialBroker::CredentialProvider',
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
    ['AWS::SCN::Dataset', 'supplychain', lower, { resourceArn: ARN, tagKeys: ['drop'] }],
  ])('%s: sends only the difference, in the stack region', async (type, client, tag, untag) => {
    const result = await run(type);
    expect(result).toMatchObject({ sent: true });
    expect(calls).toEqual([
      { client, region: 'eu-west-1', command: 'TagResourceCommand', input: tag },
      { client, region: 'eu-west-1', command: 'UntagResourceCommand', input: untag },
    ]);
    expect(Object.fromEntries(tags)).toEqual({ keep: '1', ...set, other: 'o', [SYSTEM]: 'S' });
    expect(destroyed).toEqual([client]);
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
    expect(await run(PROVIDER, { changes: [input] })).toBeUndefined();
    expect(await run('AWS::Test::Other')).toBeUndefined();
    const both = { ...bags({ a: '1' }, { a: '2' }), changes: [TAGS, input] };
    expect(await run(PROVIDER, both)).toBeUndefined();
    const removed: JsonPatchOp = { op: 'remove', path: '/Description' };
    expect(await run(PROVIDER, { changes: [TAGS, removed] })).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('changes the tags beside a secret reference it does not send', async () => {
    const reference = '{{resolve:secretsmanager:s}}';
    const context = { maskSecrets: (text: string) => text.replaceAll('hunter22', reference) };
    const same = { ...bags({ a: reference }, { a: 'hunter22' }), changes: [TAGS, input], context };
    expect(await run(PROVIDER, same)).toMatchObject({ sent: true });
    expect(JSON.stringify(calls)).not.toContain('hunter22');
    expect(calls.map((c) => c.command)).toEqual(['TagResourceCommand']);
  });

  it('leaves a property an earlier failure left unsettled to Cloud Control', async () => {
    const context = { unsettledProperties: new Set(['ProviderConfigurationInput']) };
    const same = { ...bags({ a: '1' }, { a: '1' }), changes: [TAGS, input], context };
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

describe('a refused update', () => {
  const refusal = () =>
    Object.assign(new Error('Model validation failed'), { name: 'ValidationException' });
  const text = (type: string, error: unknown = refusal()) =>
    (explainRefusedUpdate(type, error) as Error).message;

  it('says what can be changed, and what to do for a SageMaker app', () => {
    expect(text('AWS::SCN::Dataset')).toMatch(
      /^Model validation failed\n.*did not change the resource\. cdkd can change its Tags, in an update that changes nothing else on this dataset/
    );
    expect(text('AWS::SageMaker::App')).toContain('remove the app from the template');
  });

  it('keeps other types and other failures as they are', () => {
    expect(text('AWS::Test::Other')).toBe('Model validation failed');
    const denied = Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
    expect(text('AWS::SCN::Dataset', denied)).toBe('denied');
  });
});
