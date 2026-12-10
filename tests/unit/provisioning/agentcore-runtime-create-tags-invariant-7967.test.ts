/**
 * go-to-k/cdkd#7967 generated invariant: whatever a Runtime template declares
 * (top-level Tags × nested ManagedVpcResource.Tags positions × ClientToken),
 * a create against a model of AWS ends with the runtime holding EXACTLY the
 * top-level user tags, as CloudFormation's does, and every reserved `aws:`
 * key untouched. The model is AWS as measured: `CreateAgentRuntime` without
 * `tags` copies every nested `ManagedVpcResource.Tags` onto the runtime
 * (us-east-1, 2026-12-10); with `tags` it may drop them (#2762); under a
 * ClientToken it may answer an EXISTING runtime, whose out-of-band tag must
 * survive; and an organization's auto-tagger may add a tag during the READY
 * wait, which CloudFormation keeps too.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  CreateAgentRuntimeCommand,
  ListTagsForResourceCommand,
  TagResourceCommand,
  UntagResourceCommand,
} from '@aws-sdk/client-bedrock-agentcore-control';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    bedrockAgentCoreControl: {
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return { getLogger: () => ({ child: () => childLogger }) };
});

import { AgentCoreRuntimeProvider } from '../../../src/provisioning/providers/agentcore-runtime-provider.js';

const TYPE = 'AWS::BedrockAgentCore::Runtime';
const ARN = 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/r-1';
const BASE = {
  AgentRuntimeName: 'my_runtime',
  RoleArn: 'arn:aws:iam::123456789012:role/r',
  AgentRuntimeArtifact: { ContainerConfiguration: { ContainerUri: 'uri' } },
};
const DISCOVERY = 'https://idp.example.com/.well-known/openid-configuration';

const mvr = (tags: Record<string, string>) => ({
  SubnetIds: ['subnet-1'],
  SecurityGroupIds: ['sg-1'],
  Tags: tags,
});

/** Nested positions, each as the `AuthorizerConfiguration` it produces. */
const NESTED: Array<[string, Record<string, unknown> | undefined]> = [
  ['none', undefined],
  [
    'override {k}',
    { CustomJWTAuthorizer: { DiscoveryUrl: DISCOVERY, PrivateEndpointOverrides: [{ Domain: 'd', PrivateEndpoint: { ManagedVpcResource: mvr({ k: 'v' }) } }] } },
  ],
  [
    'direct {k}',
    { CustomJWTAuthorizer: { DiscoveryUrl: DISCOVERY, PrivateEndpoint: { ManagedVpcResource: mvr({ k: 'v' }) } } },
  ],
  [
    'override {k,m}',
    { CustomJWTAuthorizer: { DiscoveryUrl: DISCOVERY, PrivateEndpointOverrides: [{ Domain: 'd', PrivateEndpoint: { ManagedVpcResource: mvr({ k: 'v', m: 'w' }) } }] } },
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
/** `autotag`: no ClientToken, and a tag someone else adds during the wait. */
type Token = 'none' | 'fresh' | 'existing' | 'autotag';
const TOKENS: Token[] = ['none', 'fresh', 'existing', 'autotag'];

/** Every `tags` map below the request's top level (the SDK casing). */
function nestedSdkTags(value: unknown, depth = 0, out: Record<string, string> = {}): Record<string, string> {
  if (value === null || typeof value !== 'object') return out;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === 'tags' && depth > 0 && v && typeof v === 'object') Object.assign(out, v);
    else nestedSdkTags(v, depth + 1, out);
  }
  return out;
}

/** A model of AWS's runtime tag store, as measured. */
function modelAws(token: Token, dropSentTags: boolean): { tags: Record<string, string> } {
  const store = { tags: {} as Record<string, string> };
  mockSend.mockImplementation(async (cmd: unknown) => {
    const input = (cmd as { input: Record<string, unknown> }).input;
    if (cmd instanceof CreateAgentRuntimeCommand) {
      const copied = nestedSdkTags(input);
      const sent = input['tags'] as Record<string, string> | undefined;
      // A request without tags gets the nested tags copied; one with tags
      // keeps them, unless AWS drops them (#2762).
      const own = sent !== undefined ? (dropSentTags ? {} : { ...sent }) : copied;
      store.tags =
        token === 'existing'
          ? // An earlier create of the same request, since tagged out of band.
            { ...own, oob: 'x', 'aws:system': 's' }
          : token === 'autotag'
            ? { ...own, auto: 't', 'aws:system': 's' }
            : { ...own, 'aws:system': 's' };
      return { agentRuntimeId: 'r-1', agentRuntimeArn: ARN };
    }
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
    throw new Error(`unexpected ${(cmd as object).constructor.name}`);
  });
  return store;
}

beforeEach(() => {
  vi.stubEnv('CDKD_NO_WAIT', 'true');
  mockSend.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Runtime create ends holding exactly the top-level user tags (#7967, generated)', () => {
  const cases: Array<[string, Record<string, string>, Record<string, unknown> | undefined, Token, boolean]> = [];
  for (const [nestedName, auth] of NESTED) {
    for (const top of TOP) {
      for (const token of TOKENS) {
        for (const drop of [false, true]) {
          cases.push([`nested ${nestedName} | top ${JSON.stringify(top)} | token ${token} | drop ${drop}`, top, auth, token, drop]);
        }
      }
    }
  }
  let untagged = 0;
  let copiedRemoved = 0;

  it.each(cases)('%s', async (_name, top, auth, token, drop) => {
    const store = modelAws(token, drop);
    const provider = new AgentCoreRuntimeProvider();
    (provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = async () => {};
    const before = { n: mockSend.mock.calls.length };
    await provider.create('L', TYPE, {
      ...BASE,
      ...(Object.keys(top).length > 0 && { Tags: top }),
      ...(auth !== undefined && { AuthorizerConfiguration: auth }),
      ...((token === 'fresh' || token === 'existing') && { ClientToken: 'tok-1' }),
    });
    const user = Object.fromEntries(Object.entries(store.tags).filter(([k]) => !k.startsWith('aws:')));
    const kept = token === 'existing' ? { oob: 'x' } : token === 'autotag' ? { auto: 't' } : {};
    expect(user).toEqual({ ...top, ...kept });
    expect(store.tags['aws:system']).toBe('s');
    const untags = mockSend.mock.calls
      .slice(before.n)
      .filter(([c]) => c instanceof UntagResourceCommand);
    if (untags.length > 0) untagged++;
    if (auth !== undefined && Object.keys(top).length === 0 && untags.length > 0) copiedRemoved++;
  });

  it('the population reached every arm', () => {
    expect(cases.length).toBe(NESTED.length * TOP.length * TOKENS.length * 2);
    // Copies without top-level Tags: 4 nested shapes x 4 token modes x 2 drops.
    expect(copiedRemoved).toBe(32);
    expect(untagged).toBeGreaterThanOrEqual(32);
  });
});
