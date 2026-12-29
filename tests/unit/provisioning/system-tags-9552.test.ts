import {
  CognitoIdentityProviderClient,
  DescribeUserPoolCommand,
  UpdateUserPoolCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  BatchGetProjectsCommand,
  CodeBuildClient,
  UpdateProjectCommand,
} from '@aws-sdk/client-codebuild';
import { CodeBuildProvider } from '../../../src/provisioning/providers/codebuild-provider.js';
import { CognitoUserPoolProvider } from '../../../src/provisioning/providers/cognito-provider.js';

/**
 * go-to-k/cdkd#9552: a pool migrated from CloudFormation holds `aws:` tags, and UpdateUserPool
 * refuses a `UserPoolTags` map without them. The fake pool answers as AWS was measured to.
 */
const POOL_ID = 'us-east-1_abc123';
const SYSTEM = { 'aws:cloudformation:stack-name': 'S', 'aws:cloudformation:logical-id': 'UP' };
type Tags = Record<string, string>;

let live: Tags;
let refusal: Error;
let readFails: boolean;
const updates: (Tags | undefined)[] = [];

const systemOf = (tags: Tags): Tags =>
  Object.fromEntries(Object.entries(tags).filter(([key]) => key.startsWith('aws:')));

beforeEach(() => {
  vi.restoreAllMocks();
  vi.stubEnv('AWS_REGION', 'us-east-1');
  updates.length = 0;
  readFails = false;
  live = { ...SYSTEM, k: '1' };
  refusal = Object.assign(
    new Error('Caller is an end user and not allowed to mutate system tags'),
    { name: 'InvalidParameterException' }
  );
  vi.spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation((async (
    command: unknown
  ) => {
    if (command instanceof DescribeUserPoolCommand) {
      if (readFails) throw new Error('no read access');
      return { UserPool: { Arn: 'arn:aws:cognito-idp:us-east-1:1:userpool/x', UserPoolTags: live } };
    }
    if (command instanceof UpdateUserPoolCommand) {
      const tags = command.input.UserPoolTags;
      updates.push(tags);
      if (tags === undefined) return {};
      if (JSON.stringify(systemOf(tags)) !== JSON.stringify(systemOf(live))) throw refusal;
      live = tags;
    }
    return {};
  }) as never);
});

const update = (desired: Record<string, unknown>, previous: Record<string, unknown>) =>
  new CognitoUserPoolProvider().update('UP', POOL_ID, 'AWS::Cognito::UserPool', desired, previous);

describe('UpdateUserPool on a pool that holds aws: tags', () => {
  it.each([
    ['another property changed', { k: '1' }, { k: '1' }],
    ['a tag changed', { k: '2' }, { k: '1' }],
    ['a tag was added', { k: '1', n: 'x' }, { k: '1' }],
  ])('sends the declared tags with them: %s', async (_name, tags, previous) => {
    await update({ UserPoolName: 'b', UserPoolTags: tags }, { UserPoolTags: previous });
    expect(live).toEqual({ ...SYSTEM, ...tags });
    expect(updates).toHaveLength(2);
  });

  it('sends one update to a pool without them', async () => {
    live = { k: '1' };
    await update({ UserPoolTags: { k: '2' } }, { UserPoolTags: { k: '1' } });
    expect(updates).toEqual([{ k: '2' }]);
  });

  it('sends one update when the template declares no tags', async () => {
    await update({ UserPoolName: 'b' }, { UserPoolName: 'a' });
    expect(updates).toEqual([undefined]);
  });

  it('keeps the refusal when the live tags cannot be read', async () => {
    readFails = true;
    const error: unknown = await update({ UserPoolTags: { k: '2' } }, { UserPoolTags: { k: '1' } }).catch(
      (e: unknown) => e
    );
    const { cause } = error as { cause: Error };
    expect(cause).toBe(refusal);
    expect(cause.message).toMatch(/mutate system tags.*no read access/);
    expect(updates).toHaveLength(1);
  });

  it('surfaces any other refusal after one update', async () => {
    refusal = Object.assign(new Error('Invalid tag value'), { name: 'InvalidParameterException' });
    await expect(update({ UserPoolTags: { k: '2' } }, {})).rejects.toThrow(/UP/);
    expect(updates).toHaveLength(1);
  });
});

describe('UpdateProject on a project that holds aws: tags', () => {
  const toList = (tags: Tags) => Object.entries(tags).map(([key, value]) => ({ key, value }));
  const base = {
    ServiceRole: 'arn:aws:iam::1:role/r',
    Artifacts: { Type: 'NO_ARTIFACTS' },
    Source: { Type: 'NO_SOURCE' },
    Environment: { Type: 'LINUX_CONTAINER', ComputeType: 'BUILD_GENERAL1_SMALL', Image: 'i' },
  };
  const cfn = (tags: Tags) => Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));

  beforeEach(() => {
    vi.spyOn(CodeBuildClient.prototype, 'send').mockImplementation((async (command: unknown) => {
      if (command instanceof BatchGetProjectsCommand) return { projects: [{ tags: toList(live) }] };
      if (command instanceof UpdateProjectCommand) {
        const sent = command.input.tags;
        const tags = sent && Object.fromEntries(sent.map((tag) => [tag.key!, tag.value!]));
        updates.push(tags);
        if (tags !== undefined) {
          const [a, b] = [systemOf(tags), systemOf(live)].map((t) => Object.keys(t).sort().join());
          if (a !== b) throw refusal;
          live = tags;
        }
        return { project: { name: 'p', arn: 'arn:aws:codebuild:us-east-1:1:project/p' } };
      }
      return {};
    }) as never);
  });

  const updateProject = (desired: object, previous: object) =>
    new CodeBuildProvider().update(
      'Cb',
      'p',
      'AWS::CodeBuild::Project',
      { ...base, ...desired },
      { ...base, ...previous }
    );

  it('sends the declared tags with them', async () => {
    await updateProject({ Tags: cfn({ k: '2' }) }, { Tags: cfn({ k: '1' }) });
    expect(live).toEqual({ ...SYSTEM, k: '2' });
  });

  it('keeps them when the template drops its own tags', async () => {
    await updateProject({}, { Tags: cfn({ k: '1' }) });
    expect(live).toEqual(SYSTEM);
  });

  it('sends one update to a project without them', async () => {
    live = { k: '1' };
    await updateProject({ Tags: cfn({ k: '2' }) }, { Tags: cfn({ k: '1' }) });
    expect(updates).toEqual([{ k: '2' }]);
  });
});
