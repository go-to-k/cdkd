/**
 * go-to-k/cdkd#7967: `CreateAgentRuntime` sent with no top-level `tags` copies
 * the nested `ManagedVpcResource.Tags` onto the runtime itself (measured
 * us-east-1, override and non-override `PrivateEndpoint`). CloudFormation
 * never meets the copy (its request always carries `aws:cloudformation:*`
 * tags), so its runtime holds exactly the template's top-level `Tags`. cdkd's
 * create now ends the same way: every user key the top-level `Tags` does not
 * declare is untagged. Update never reconciles: AWS never copies there, and
 * CloudFormation keeps a tag added out of band.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  CreateAgentRuntimeCommand,
  DeleteAgentRuntimeCommand,
  GetAgentRuntimeCommand,
  ListTagsForResourceCommand,
  TagResourceCommand,
  UntagResourceCommand,
  UpdateAgentRuntimeCommand,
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
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { AgentCoreRuntimeProvider } from '../../../src/provisioning/providers/agentcore-runtime-provider.js';
import { nestedTagKeys } from '../../../src/provisioning/providers/agentcore-runtime/create-tags.js';
import { isAuxiliaryFailure } from '../../../src/provisioning/auxiliary-failure.js';

const TYPE = 'AWS::BedrockAgentCore::Runtime';
const ID = 'runtime-1';
const ARN = `arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/${ID}`;
const BASE = {
  AgentRuntimeName: 'my_runtime',
  RoleArn: 'arn:aws:iam::123456789012:role/r',
  AgentRuntimeArtifact: { ContainerConfiguration: { ContainerUri: 'uri' } },
};
const MVR = { SubnetIds: ['subnet-1'], SecurityGroupIds: ['sg-1'], Tags: { k: 'v' } };
const OVERRIDE_AUTH = {
  AuthorizerConfiguration: {
    CustomJWTAuthorizer: {
      DiscoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
      PrivateEndpointOverrides: [
        { Domain: 'idp.example.com', PrivateEndpoint: { ManagedVpcResource: MVR } },
      ],
    },
  },
};
const DIRECT_AUTH = {
  AuthorizerConfiguration: {
    CustomJWTAuthorizer: {
      DiscoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
      PrivateEndpoint: { ManagedVpcResource: MVR },
    },
  },
};

function commandsSent(): unknown[] {
  return mockSend.mock.calls.map((c) => c[0]);
}
function sent<T>(ctor: new (...args: never[]) => T): Array<Record<string, unknown>> {
  return commandsSent()
    .filter((c) => c instanceof ctor)
    .map((c) => (c as { input: Record<string, unknown> }).input);
}

/** AWS as measured: create answers the runtime, ListTags answers `live`. */
function awsAnswering(live: Record<string, string>): void {
  mockSend.mockImplementation(async (cmd: unknown) => {
    if (cmd instanceof CreateAgentRuntimeCommand) return { agentRuntimeId: ID, agentRuntimeArn: ARN };
    if (cmd instanceof ListTagsForResourceCommand) return { tags: live };
    return {};
  });
}

beforeEach(() => {
  vi.stubEnv('CDKD_NO_WAIT', 'true');
  vi.clearAllMocks();
  mockSend.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function provider(): AgentCoreRuntimeProvider {
  const p = new AgentCoreRuntimeProvider();
  (p as unknown as { sleep: (ms: number) => Promise<void> }).sleep = async () => {};
  return p;
}

describe('AgentCoreRuntimeProvider create removes tags AWS copied from nested ManagedVpcResource.Tags (#7967)', () => {
  it.each([
    ['PrivateEndpointOverrides[]', OVERRIDE_AUTH],
    ['PrivateEndpoint', DIRECT_AUTH],
  ])('no top-level Tags, nested %s Tags: the copied key is untagged', async (_label, auth) => {
    awsAnswering({ k: 'v', 'aws:system': 'x' });
    const result = await provider().create('L', TYPE, { ...BASE, ...auth });
    expect(result.physicalId).toBe(ID);
    // The request carried no top-level tags: the condition AWS copies under.
    expect('tags' in sent(CreateAgentRuntimeCommand)[0]!).toBe(false);
    expect(sent(ListTagsForResourceCommand)).toEqual([{ resourceArn: ARN }]);
    expect(sent(UntagResourceCommand)).toEqual([{ resourceArn: ARN, tagKeys: ['k'] }]);
    expect(sent(TagResourceCommand)).toEqual([]);
  });

  it('top-level Tags plus an undeclared live key: only the undeclared user key is untagged', async () => {
    awsAnswering({ a: '1', k: 'v', 'aws:cloudformation:stack-name': 's' });
    await provider().create('L', TYPE, { ...BASE, ...OVERRIDE_AUTH, Tags: { a: '1' } });
    expect(sent(UntagResourceCommand)).toEqual([{ resourceArn: ARN, tagKeys: ['k'] }]);
    expect(sent(TagResourceCommand)).toEqual([]);
  });

  it('a key declared both top-level and nested keeps the top-level value', async () => {
    awsAnswering({ k: 'v' });
    await provider().create('L', TYPE, { ...BASE, ...OVERRIDE_AUTH, Tags: { k: 'top' } });
    expect(sent(TagResourceCommand)).toEqual([{ resourceArn: ARN, tags: { k: 'top' } }]);
    expect(sent(UntagResourceCommand)).toEqual([]);
  });

  it('a live key no nested Tags declares (an auto-tagger during the READY wait) is kept', async () => {
    awsAnswering({ a: '1', extra: 'e' });
    await provider().create('L', TYPE, { ...BASE, Tags: { a: '1' } });
    expect(sent(UntagResourceCommand)).toEqual([]);
    awsAnswering({ k: 'v', extra: 'e' });
    mockSend.mockClear();
    await provider().create('L', TYPE, { ...BASE, ...OVERRIDE_AUTH });
    expect(sent(UntagResourceCommand)).toEqual([{ resourceArn: ARN, tagKeys: ['k'] }]);
  });

  it('a runtime already holding exactly its declared tags gets no write', async () => {
    awsAnswering({ a: '1', 'aws:x': 'y' });
    await provider().create('L', TYPE, { ...BASE, ...OVERRIDE_AUTH, Tags: { a: '1' } });
    expect(sent(UntagResourceCommand)).toEqual([]);
    expect(sent(TagResourceCommand)).toEqual([]);
  });

  it('never untags a reserved aws: key, even one a nested Tags names', async () => {
    awsAnswering({ k: 'v', 'aws:x': 'y' });
    const auth = {
      AuthorizerConfiguration: {
        CustomJWTAuthorizer: {
          DiscoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
          PrivateEndpoint: { ManagedVpcResource: { ...MVR, Tags: { k: 'v', 'aws:x': 'y' } } },
        },
      },
    };
    await provider().create('L', TYPE, { ...BASE, ...auth });
    expect(sent(UntagResourceCommand)).toEqual([{ resourceArn: ARN, tagKeys: ['k'] }]);
  });

  it('no top-level and no nested Tags: no tag call at all', async () => {
    awsAnswering({});
    await provider().create('L', TYPE, { ...BASE });
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('under a declared ClientToken (an existing runtime) an out-of-band key is kept', async () => {
    awsAnswering({ k: 'v', oob: 'x' });
    await provider().create('L', TYPE, { ...BASE, ...OVERRIDE_AUTH, ClientToken: 'tok-1' });
    expect(sent(UntagResourceCommand)).toEqual([{ resourceArn: ARN, tagKeys: ['k'] }]);
  });

  it('reconciles a rollback replay re-create the same way', async () => {
    awsAnswering({ k: 'v' });
    await provider().create('L', TYPE, { ...BASE, ...OVERRIDE_AUTH }, { replayingState: true });
    expect(sent(UntagResourceCommand)).toEqual([{ resourceArn: ARN, tagKeys: ['k'] }]);
  });

  it('a failed UntagResource fails the create as an auxiliary failure and retires the runtime', async () => {
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof CreateAgentRuntimeCommand) return { agentRuntimeId: ID, agentRuntimeArn: ARN };
      if (cmd instanceof ListTagsForResourceCommand) return { tags: { k: 'v' } };
      if (cmd instanceof UntagResourceCommand) {
        throw Object.assign(new Error('nope'), { name: 'ValidationException', $metadata: {} });
      }
      if (cmd instanceof DeleteAgentRuntimeCommand) return {};
      if (cmd instanceof GetAgentRuntimeCommand) {
        throw Object.assign(new Error('gone'), { name: 'ResourceNotFoundException', $metadata: {} });
      }
      return {};
    });
    const err = await provider()
      .create('L', TYPE, { ...BASE, ...OVERRIDE_AUTH })
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect((err as Error).message).toMatch(/Failed to create BedrockAgentCore Runtime L/);
    expect(isAuxiliaryFailure(err)).toBe(true);
    expect(sent(UntagResourceCommand)).toHaveLength(1);
    expect(sent(DeleteAgentRuntimeCommand)).toEqual([{ agentRuntimeId: ID }]);
  });

  it('a failed tag read with nested Tags fails the create rather than keeping unseen copied tags', async () => {
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof CreateAgentRuntimeCommand) return { agentRuntimeId: ID, agentRuntimeArn: ARN };
      if (cmd instanceof ListTagsForResourceCommand) {
        throw Object.assign(new Error('denied'), { name: 'AccessDeniedException', $metadata: {} });
      }
      if (cmd instanceof GetAgentRuntimeCommand) {
        throw Object.assign(new Error('gone'), { name: 'ResourceNotFoundException', $metadata: {} });
      }
      return {};
    });
    const err = await provider()
      .create('L', TYPE, { ...BASE, ...OVERRIDE_AUTH, Tags: { a: '1' } })
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(isAuxiliaryFailure(err)).toBe(true);
    expect(sent(TagResourceCommand)).toEqual([]);
    expect(sent(UntagResourceCommand)).toEqual([]);
    expect(sent(DeleteAgentRuntimeCommand)).toEqual([{ agentRuntimeId: ID }]);
  });
});

describe('AgentCoreRuntimeProvider update never reconciles against the live tags (#7967)', () => {
  it('an out-of-band key survives an update, nested Tags or not', async () => {
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof UpdateAgentRuntimeCommand) return { agentRuntimeId: ID, agentRuntimeArn: ARN };
      if (cmd instanceof ListTagsForResourceCommand) return { tags: { a: '1', oob: 'x', k: 'v' } };
      return {};
    });
    await provider().update(
      'L',
      ID,
      TYPE,
      { ...BASE, ...OVERRIDE_AUTH, Tags: { a: '1' }, EnvironmentVariables: { X: '2' } },
      { ...BASE, ...OVERRIDE_AUTH, Tags: { a: '1' }, EnvironmentVariables: { X: '1' } }
    );
    expect(sent(ListTagsForResourceCommand)).toEqual([]);
    expect(sent(UntagResourceCommand)).toEqual([]);
    expect(sent(TagResourceCommand)).toEqual([]);
  });

  it('nested Tags added by an update untag nothing', async () => {
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof UpdateAgentRuntimeCommand) return { agentRuntimeId: ID, agentRuntimeArn: ARN };
      return {};
    });
    await provider().update('L', ID, TYPE, { ...BASE, ...OVERRIDE_AUTH }, { ...BASE });
    expect(sent(UntagResourceCommand)).toEqual([]);
    expect(sent(ListTagsForResourceCommand)).toEqual([]);
  });
});

describe('nestedTagKeys (#7967)', () => {
  it('collects map and {Key, Value} list keys below the top level only', () => {
    expect(
      [
        ...nestedTagKeys({
          Tags: { top: '1' },
          EnvironmentVariables: { Tags: 'scalar' },
          A: { Tags: { m: '1' } },
          B: [{ C: { Tags: [{ Key: 'l', Value: '2' }] } }],
        }),
      ].sort()
    ).toEqual(['l', 'm']);
  });

  it('finds both ManagedVpcResource positions', () => {
    expect([...nestedTagKeys(OVERRIDE_AUTH)]).toEqual(['k']);
    expect([...nestedTagKeys(DIRECT_AUTH)]).toEqual(['k']);
    expect(nestedTagKeys({ ...BASE, Tags: { a: '1' } }).size).toBe(0);
  });
});
