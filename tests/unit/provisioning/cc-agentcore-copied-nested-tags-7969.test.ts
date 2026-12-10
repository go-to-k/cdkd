/**
 * go-to-k/cdkd#7969: Cloud Control's `CreateGateway` carries no `tags` when
 * the template declares no top-level `Tags`, so AWS copies the nested
 * `ManagedVpcResource.Tags` onto the gateway (measured us-east-1, CloudTrail;
 * the #7967 mechanism). CloudFormation's gateway holds none. cdkd's Cloud
 * Control create now untags every live user key a nested `Tags` declares and
 * the top-level `Tags` does not, through #7967's reconcile; the Runtime gets
 * the same on this route. Harness and OAuth2CredentialProvider were measured
 * not to copy and make no extra call.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  ListTagsForResourceCommand,
  TagResourceCommand,
  ThrottlingException,
  UntagResourceCommand,
} from '@aws-sdk/client-bedrock-agentcore-control';

const mockCcSend = vi.fn();
const mockCfnSend = vi.fn();
const mockTagSend = vi.fn();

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
import {
  createdBeforeFailure,
  isAuxiliaryFailure,
} from '../../../src/provisioning/auxiliary-failure.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

const GATEWAY = 'AWS::BedrockAgentCore::Gateway';
const RUNTIME = 'AWS::BedrockAgentCore::Runtime';
const GW_ID = 'gw-1';
const GW_ARN = `arn:aws:bedrock-agentcore:us-west-2:123456789012:gateway/${GW_ID}`;
const RT_ID = 'rt-1';
const RT_ARN = `arn:aws:bedrock-agentcore:us-west-2:123456789012:runtime/${RT_ID}`;

const authWith = (tags: unknown): Record<string, unknown> => ({
  AuthorizerConfiguration: {
    CustomJWTAuthorizer: {
      DiscoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
      PrivateEndpoint: {
        ManagedVpcResource: { VpcIdentifier: 'vpc-1', SubnetIds: ['subnet-1'], Tags: tags },
      },
    },
  },
});
const GW_BASE = { Name: 'gw', AuthorizerType: 'CUSTOM_JWT', ProtocolType: 'MCP', RoleArn: 'r' };

interface Harness {
  provider: CloudControlProvider;
  deleted: unknown[][];
  regions: string[];
  sleeps: number[];
}

/** A provider whose Cloud Control create succeeds with `model`. */
function harness(id: string, model: Record<string, unknown>): Harness {
  const provider = new CloudControlProvider();
  const deleted: unknown[][] = [];
  const regions: string[] = [];
  const sleeps: number[] = [];
  const p = provider as unknown as Record<string, unknown>;
  p['waitForOperation'] = async () => ({ Identifier: id, ResourceModel: JSON.stringify(model) });
  p['mergeSparseModelReadback'] = async (_t: string, _id: string, a: unknown) => a;
  p['enrichResourceAttributes'] = async (_t: string, _id: string, a: unknown) => a;
  p['maskDeployedNonAttributeKeys'] = async (a: unknown) => a;
  p['sleep'] = async (ms: number) => {
    sleeps.push(ms);
  };
  p['delete'] = async (...args: unknown[]) => {
    deleted.push(args);
  };
  provider.copiedTagClientIn = async (region) => {
    regions.push(region);
    return { send: mockTagSend, destroy: () => {} } as never;
  };
  return { provider, deleted, regions, sleeps };
}

function sent<T>(ctor: new (...args: never[]) => T): Array<Record<string, unknown>> {
  return mockTagSend.mock.calls
    .map((c) => c[0] as unknown)
    .filter((c) => c instanceof ctor)
    .map((c) => (c as { input: Record<string, unknown> }).input);
}

function liveTags(live: Record<string, string>): void {
  mockTagSend.mockImplementation(async (cmd: unknown) =>
    cmd instanceof ListTagsForResourceCommand ? { tags: live } : {}
  );
}

beforeEach(() => {
  mockCcSend.mockReset();
  mockCfnSend.mockReset();
  mockTagSend.mockReset();
  mockCcSend.mockResolvedValue({ ProgressEvent: { RequestToken: 'token-1' } });
  mockCfnSend.mockResolvedValue({ Schema: JSON.stringify({}) });
});

describe('Cloud Control create removes the nested tags AWS copies onto an AgentCore Gateway (#7969)', () => {
  it('no top-level Tags: the copied key is untagged, an aws: key is kept', async () => {
    liveTags({ k: 'v', 'aws:system': 'x' });
    const h = harness(GW_ID, { GatewayArn: GW_ARN });
    const result = await h.provider.create('Gw', GATEWAY, { ...GW_BASE, ...authWith({ k: 'v' }) });
    expect(result.physicalId).toBe(GW_ID);
    expect(sent(ListTagsForResourceCommand)).toEqual([{ resourceArn: GW_ARN }]);
    expect(sent(UntagResourceCommand)).toEqual([{ resourceArn: GW_ARN, tagKeys: ['k'] }]);
    expect(sent(TagResourceCommand)).toEqual([]);
    // The client is pinned to the gateway's own region, read from its ARN.
    expect(h.regions).toEqual(['us-west-2']);
    expect(h.deleted).toEqual([]);
  });

  it('a key the top-level Tags also declares is kept; only the nested-only key goes', async () => {
    liveTags({ a: '1', k: 'v', shared: 's' });
    const h = harness(GW_ID, { GatewayArn: GW_ARN });
    await h.provider.create('Gw', GATEWAY, {
      ...GW_BASE,
      ...authWith({ k: 'v', shared: 's' }),
      Tags: { a: '1', shared: 's' },
    });
    expect(sent(UntagResourceCommand)).toEqual([{ resourceArn: GW_ARN, tagKeys: ['k'] }]);
    expect(sent(TagResourceCommand)).toEqual([]);
  });

  it('a live key no nested Tags declares (another party added it) is kept', async () => {
    liveTags({ k: 'v', 'org:auto-tag': 'x' });
    const h = harness(GW_ID, { GatewayArn: GW_ARN });
    await h.provider.create('Gw', GATEWAY, { ...GW_BASE, ...authWith({ k: 'v' }) });
    expect(sent(UntagResourceCommand)).toEqual([{ resourceArn: GW_ARN, tagKeys: ['k'] }]);
  });

  it('a nested-declared key holding another value (another party set it) is kept', async () => {
    liveTags({ k: 'org-value', m: 'w' });
    const h = harness(GW_ID, { GatewayArn: GW_ARN });
    await h.provider.create('Gw', GATEWAY, { ...GW_BASE, ...authWith({ k: 'v', m: 'w' }) });
    expect(sent(UntagResourceCommand)).toEqual([{ resourceArn: GW_ARN, tagKeys: ['m'] }]);
  });

  it('nested Tags as a {Key, Value} list count too', async () => {
    liveTags({ k: 'v' });
    const h = harness(GW_ID, { GatewayArn: GW_ARN });
    await h.provider.create('Gw', GATEWAY, {
      ...GW_BASE,
      ...authWith([{ Key: 'k', Value: 'v' }]),
    });
    expect(sent(UntagResourceCommand)).toEqual([{ resourceArn: GW_ARN, tagKeys: ['k'] }]);
  });

  it('a transient read failure is retried in place', async () => {
    let reads = 0;
    mockTagSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof ListTagsForResourceCommand) {
        reads++;
        if (reads === 1) throw new ThrottlingException({ message: 'slow down', $metadata: {} });
        return { tags: { k: 'v' } };
      }
      return {};
    });
    const h = harness(GW_ID, { GatewayArn: GW_ARN });
    await h.provider.create('Gw', GATEWAY, { ...GW_BASE, ...authWith({ k: 'v' }) });
    expect(reads).toBe(2);
    expect(h.sleeps).toEqual([500]);
    expect(sent(UntagResourceCommand)).toEqual([{ resourceArn: GW_ARN, tagKeys: ['k'] }]);
  });

  it.each([
    ['a Gateway with no nested Tags (top-level Tags only)', GATEWAY, { ...GW_BASE, Tags: { a: '1' } }],
    ['a Gateway with no tags at all', GATEWAY, GW_BASE],
    ['a Harness (measured: no copy)', 'AWS::BedrockAgentCore::Harness', authWith({ k: 'v' })],
    [
      'an OAuth2CredentialProvider (measured: no copy)',
      'AWS::BedrockAgentCore::OAuth2CredentialProvider',
      authWith({ k: 'v' }),
    ],
  ])('%s: no tag call and no client', async (_label, type, props) => {
    const h = harness(GW_ID, { GatewayArn: GW_ARN });
    await h.provider.create('R', type, props as Record<string, unknown>);
    expect(mockTagSend).not.toHaveBeenCalled();
    expect(h.regions).toEqual([]);
  });

  it('a Runtime created through Cloud Control is reconciled the same way', async () => {
    liveTags({ k: 'v' });
    const h = harness(RT_ID, { AgentRuntimeArn: RT_ARN });
    await h.provider.create('Rt', RUNTIME, { AgentRuntimeName: 'rt', ...authWith({ k: 'v' }) });
    expect(sent(UntagResourceCommand)).toEqual([{ resourceArn: RT_ARN, tagKeys: ['k'] }]);
  });
});

describe('a failed reconcile fails the create as CloudFormation would (#7969)', () => {
  it('a failed read: auxiliary, non-retryable, the new gateway deleted again', async () => {
    mockTagSend.mockRejectedValue(
      Object.assign(new Error('User: arn:aws:sts::123456789012:assumed-role/x is not authorized'), {
        name: 'AccessDeniedException',
      })
    );
    const h = harness(GW_ID, { GatewayArn: GW_ARN });
    const error = await h.provider
      .create('Gw', GATEWAY, { ...GW_BASE, ...authWith({ k: 'v' }) })
      .then(() => undefined)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(isAuxiliaryFailure(error)).toBe(true);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(h.deleted.map((a) => [a[0], a[1], a[2]])).toEqual([['Gw', GW_ID, GATEWAY]]);
    expect(createdBeforeFailure(error, 'Gw', GATEWAY)).toBeUndefined();
    expect((error as Error).message).toContain('deleted again');
    // The caller's principal is masked, as for any persisted Cloud Control failure.
    expect((error as Error).message).not.toContain('123456789012');
  });

  it('a failed untag whose cleanup delete also fails names the survivor for rollback', async () => {
    mockTagSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof ListTagsForResourceCommand) return { tags: { k: 'v' } };
      throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
    });
    const h = harness(GW_ID, { GatewayArn: GW_ARN });
    (h.provider as unknown as Record<string, unknown>)['delete'] = async () => {
      throw new Error('delete refused');
    };
    const error = await h.provider
      .create('Gw', GATEWAY, { ...GW_BASE, ...authWith({ k: 'v' }) })
      .then(() => undefined)
      .catch((e: unknown) => e);
    expect(isAuxiliaryFailure(error)).toBe(true);
    expect(createdBeforeFailure(error, 'Gw', GATEWAY)).toBe(GW_ID);
    expect((error as Error).message).toContain('aws cloudcontrol delete-resource');
  });

  it('under a declared ClientToken the resource is left in place, never deleted', async () => {
    mockTagSend.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
    const h = harness(RT_ID, { AgentRuntimeArn: RT_ARN });
    const error = await h.provider
      .create('Rt', RUNTIME, { AgentRuntimeName: 'rt', ClientToken: 't', ...authWith({ k: 'v' }) })
      .then(() => undefined)
      .catch((e: unknown) => e);
    expect(h.deleted).toEqual([]);
    expect(createdBeforeFailure(error, 'Rt', RUNTIME)).toBe(RT_ID);
    expect((error as Error).message).toContain('ClientToken');
  });

  it('a model without the ARN fails the create (the copied tag cannot be read)', async () => {
    const h = harness(GW_ID, {});
    const error = await h.provider
      .create('Gw', GATEWAY, { ...GW_BASE, ...authWith({ k: 'v' }) })
      .then(() => undefined)
      .catch((e: unknown) => e);
    expect((error as Error).message).toContain('GatewayArn');
    expect(mockTagSend).not.toHaveBeenCalled();
    expect(h.deleted.length).toBe(1);
  });
});
