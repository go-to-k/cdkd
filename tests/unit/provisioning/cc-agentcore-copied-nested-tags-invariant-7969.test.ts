/**
 * go-to-k/cdkd#7969 generated invariant, the Cloud Control route's twin of
 * `agentcore-runtime-create-tags-invariant-7967.test.ts`: whatever a Gateway
 * or Runtime template declares (top-level Tags × nested ManagedVpcResource.Tags
 * positions), a Cloud Control create against a model of AWS ends with the
 * resource holding EXACTLY the top-level user tags plus a tag another party
 * added, as CloudFormation's does, with every `aws:` key untouched. The
 * model is AWS as measured: Cloud Control's create sends no `tags` when the
 * template declares no top-level `Tags`, and AWS then copies every nested
 * `ManagedVpcResource.Tags` onto the resource (#7969 CloudTrail, #7967); a
 * create sent with tags may answer without them (#2762); an auto-tagger may
 * add a tag before cdkd reads.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { CreateResourceCommand } from '@aws-sdk/client-cloudcontrol';
import {
  ListTagsForResourceCommand,
  TagResourceCommand,
  UntagResourceCommand,
} from '@aws-sdk/client-bedrock-agentcore-control';

const mockCcSend = vi.fn();
const mockCfnSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: mockCfnSend },
  }),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';

const DISCOVERY = 'https://idp.example.com/.well-known/openid-configuration';
const mvr = (tags: Record<string, string>) => ({ SubnetIds: ['subnet-1'], Tags: tags });

const TYPES: Array<[string, string, Record<string, unknown>]> = [
  ['AWS::BedrockAgentCore::Gateway', 'GatewayArn', { Name: 'gw', RoleArn: 'r' }],
  ['AWS::BedrockAgentCore::Runtime', 'AgentRuntimeArn', { AgentRuntimeName: 'rt' }],
];
const NESTED: Array<[string, Record<string, unknown> | undefined]> = [
  ['none', undefined],
  [
    'direct {k}',
    { CustomJWTAuthorizer: { DiscoveryUrl: DISCOVERY, PrivateEndpoint: { ManagedVpcResource: mvr({ k: 'v' }) } } },
  ],
  [
    'override {k}',
    { CustomJWTAuthorizer: { DiscoveryUrl: DISCOVERY, PrivateEndpointOverrides: [{ Domain: 'd', PrivateEndpoint: { ManagedVpcResource: mvr({ k: 'v' }) } }] } },
  ],
  [
    'direct {k,m}',
    { CustomJWTAuthorizer: { DiscoveryUrl: DISCOVERY, PrivateEndpoint: { ManagedVpcResource: mvr({ k: 'v', m: 'w' }) } } },
  ],
  [
    'direct {n} + two overrides {k} {m}',
    {
      CustomJWTAuthorizer: {
        DiscoveryUrl: DISCOVERY,
        PrivateEndpoint: { ManagedVpcResource: mvr({ n: '1' }) },
        PrivateEndpointOverrides: [
          { Domain: 'd1', PrivateEndpoint: { ManagedVpcResource: mvr({ k: 'v' }) } },
          { Domain: 'd2', PrivateEndpoint: { ManagedVpcResource: mvr({ m: 'w' }) } },
        ],
      },
    },
  ],
];
const TOP: Array<Record<string, string>> = [{}, { a: '1' }, { k: 'top' }, { a: '1', m: 'top' }];
/** Another party's tag: none, a new key, or a nested-declared key set to its own value. */
type Autotag = 'none' | 'new' | 'same-key';
const AUTOTAG: Autotag[] = ['none', 'new', 'same-key'];

/** Every `Tags` map below the desired state's top level. */
function nestedTags(value: unknown, depth = 0, out: Record<string, string> = {}): Record<string, string> {
  if (value === null || typeof value !== 'object') return out;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === 'Tags' && depth > 0 && v && typeof v === 'object') Object.assign(out, v);
    else nestedTags(v, depth + 1, out);
  }
  return out;
}

beforeEach(() => {
  mockCcSend.mockReset();
  mockCfnSend.mockReset();
  mockCfnSend.mockResolvedValue({ Schema: JSON.stringify({}) });
});

describe('a Cloud Control AgentCore create ends holding exactly the top-level user tags (#7969, generated)', () => {
  const cases: Array<
    [string, string, string, Record<string, unknown>, Record<string, string>, Record<string, unknown> | undefined, Autotag, boolean]
  > = [];
  for (const [type, arnAttr, base] of TYPES) {
    for (const [nestedName, auth] of NESTED) {
      for (const top of TOP) {
        for (const autotag of AUTOTAG) {
          for (const drop of [false, true]) {
            cases.push([
              `${type} | nested ${nestedName} | top ${JSON.stringify(top)} | autotag ${autotag} | drop ${drop}`,
              type,
              arnAttr,
              base,
              top,
              auth,
              autotag,
              drop,
            ]);
          }
        }
      }
    }
  }
  let copiedRemoved = 0;

  it.each(cases)('%s', async (_name, type, arnAttr, base, top, auth, autotag, drop) => {
    const arn = `arn:aws:bedrock-agentcore:us-east-1:123456789012:x/id-1`;
    const store = { tags: {} as Record<string, string> };
    mockCcSend.mockImplementation(async (cmd: unknown) => {
      if (!(cmd instanceof CreateResourceCommand)) throw new Error('unexpected Cloud Control call');
      const desired = JSON.parse(cmd.input.DesiredState!) as Record<string, unknown>;
      const sent = desired['Tags'] as Record<string, string> | undefined;
      const own = sent !== undefined ? (drop ? {} : { ...sent }) : nestedTags(desired);
      store.tags = {
        ...own,
        ...(autotag === 'new' && { auto: 't' }),
        ...(autotag === 'same-key' && { k: 'org' }),
        'aws:system': 's',
      };
      return { ProgressEvent: { RequestToken: 'tok' } };
    });
    const tagSend = vi.fn(async (cmd: unknown) => {
      const input = (cmd as { input: Record<string, unknown> }).input;
      if (cmd instanceof ListTagsForResourceCommand) return { tags: { ...store.tags } };
      if (cmd instanceof TagResourceCommand) {
        Object.assign(store.tags, input['tags']);
        return {};
      }
      if (cmd instanceof UntagResourceCommand) {
        for (const k of input['tagKeys'] as string[]) {
          if (k.startsWith('aws:')) throw new Error(`untagged reserved ${k}`);
          delete store.tags[k];
        }
        return {};
      }
      throw new Error('unexpected tag call');
    });
    const provider = new CloudControlProvider();
    const p = provider as unknown as Record<string, unknown>;
    p['waitForOperation'] = async () => ({
      Identifier: 'id-1',
      ResourceModel: JSON.stringify({ [arnAttr]: arn }),
    });
    p['mergeSparseModelReadback'] = async (_t: string, _id: string, a: unknown) => a;
    p['enrichResourceAttributes'] = async (_t: string, _id: string, a: unknown) => a;
    p['maskDeployedNonAttributeKeys'] = async (a: unknown) => a;
    p['sleep'] = async () => {};
    provider.copiedTagClientIn = async () => ({ send: tagSend, destroy: () => {} }) as never;

    await provider.create('L', type, {
      ...base,
      ...(Object.keys(top).length > 0 && { Tags: top }),
      ...(auth !== undefined && { AuthorizerConfiguration: auth }),
    });
    const user = Object.fromEntries(Object.entries(store.tags).filter(([k]) => !k.startsWith('aws:')));
    // With no nested Tags no call is made, so a dropped top-level tag stays
    // dropped: CloudFormation meets the same handler there (#7969 measures
    // nothing else), and the reconcile costs a template without nested
    // Tags nothing.
    const expectedTop = auth === undefined && drop ? {} : top;
    // The other party's value survives unless the top-level Tags declares
    // the key, which the top-up sets back (only when a call is made).
    const expected =
      autotag === 'new'
        ? { ...expectedTop, auto: 't' }
        : autotag === 'same-key'
          ? { ...expectedTop, k: 'org', ...(auth !== undefined && top) }
          : expectedTop;
    expect(user).toEqual(expected);
    expect(store.tags['aws:system']).toBe('s');
    if (auth === undefined) expect(tagSend).not.toHaveBeenCalled();
    const untagged = tagSend.mock.calls.some(([c]) => c instanceof UntagResourceCommand);
    if (auth !== undefined && Object.keys(top).length === 0 && untagged) copiedRemoved++;
  });

  it('the population reached every arm', () => {
    expect(cases.length).toBe(TYPES.length * NESTED.length * TOP.length * AUTOTAG.length * 2);
    // Copies removed without top-level Tags: 2 types x 4 nested shapes x 2 drops
    // x 3 modes, less the 'same-key' runs where `k` was the only copied key
    // (direct {k}, override {k}: 2 types x 2 shapes x 2 drops).
    expect(copiedRemoved).toBe(48 - 8);
  });
});
