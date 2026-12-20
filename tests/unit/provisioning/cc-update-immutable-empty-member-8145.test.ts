import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8145: #8078 removes a Cloud Control read model's undeclared
// empty members before every update. A user pool's read model holds
// `AliasAttributes: []` and `UsernameAttributes: []`, which the registry
// schema leaves mutable, and Cognito refuses their removal ("Updates are not
// allowed for property - AliasAttributes", measured on a CC-created pool with
// a Tags-only patch; the same patch without the removal succeeds, and a
// removal of `AutoVerifiedAttributes: []` is accepted).

const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockCloudFormationSend = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudFormation: { send: mockCloudFormationSend },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => child),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  clearRemovableMembersCache,
  removableMembersOf,
  sendWithEmptyKeyRetry,
  withUndeclaredEmptyMembersRemoved,
} from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import {
  CC_UPDATE_REFUSED_PATHS,
  immutablePathsBeyondSchema,
} from '../../../src/provisioning/cc-update-immutable-paths.js';
import { createTimeOnlyChanges } from '../../../src/provisioning/providers/cognito/shared.js';
import { SPEC_REPLACEMENT_PATHS } from '../../../src/analyzer/replacement-rules/spec-replacement-properties.generated.js';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';

const TYPE = 'AWS::Cognito::UserPool';

// The registry schema's shape for the members these tests touch (trimmed from
// AWS::Cognito::UserPool's: no createOnlyProperties at all).
const POOL_SCHEMA = {
  properties: {
    UserPoolName: { type: 'string' },
    UserPoolTags: { type: 'object', patternProperties: { '.*': { type: 'string' } } },
    AliasAttributes: { type: 'array', items: { type: 'string' } },
    UsernameAttributes: { type: 'array', items: { type: 'string' } },
    AutoVerifiedAttributes: { type: 'array', items: { type: 'string' } },
    UsernameConfiguration: { $ref: '#/definitions/UsernameConfiguration' },
    UserAttributeUpdateSettings: { $ref: '#/definitions/UserAttributeUpdateSettings' },
    Arn: { type: 'string' },
  },
  definitions: {
    UsernameConfiguration: { type: 'object', properties: { CaseSensitive: { type: 'boolean' } } },
    UserAttributeUpdateSettings: {
      type: 'object',
      properties: {
        AttributesRequireVerificationBeforeUpdate: { type: 'array', items: { type: 'string' } },
      },
      required: ['AttributesRequireVerificationBeforeUpdate'],
    },
  },
  createOnlyProperties: [],
  readOnlyProperties: ['/properties/Arn', '/properties/UserPoolId'],
};

// The members of the measured read model (a CC-created pool declaring only
// UserPoolTags) that matter here.
const LIVE = {
  UserPoolTags: { 'cdkd-phase': 'a' },
  UserPoolName: 'pool',
  AliasAttributes: [],
  UsernameAttributes: [],
  AutoVerifiedAttributes: [],
  UserAttributeUpdateSettings: { AttributesRequireVerificationBeforeUpdate: [] },
  Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_x',
};
const TEMPLATE = { UserPoolTags: { 'cdkd-phase': 'a' } };
const TAGS: JsonPatchOp = { op: 'replace', path: '/UserPoolTags', value: { 'cdkd-phase': 'b' } };
const REMOVE_ALIAS: JsonPatchOp = { op: 'remove', path: '/AliasAttributes' };
const REMOVE_USERNAME: JsonPatchOp = { op: 'remove', path: '/UsernameAttributes' };
const REMOVE_AUTO_VERIFIED: JsonPatchOp = { op: 'remove', path: '/AutoVerifiedAttributes' };

describe('the undeclared-empty-member pass on a user pool (go-to-k/cdkd#8145)', () => {
  it('without the immutable paths (the #8078 guard) it removed AliasAttributes / UsernameAttributes', () => {
    // The cause: the schema alone leaves both removable.
    const patch = withUndeclaredEmptyMembersRemoved(
      [TAGS],
      TEMPLATE,
      LIVE,
      removableMembersOf(POOL_SCHEMA)
    );
    expect(patch).toContainEqual(REMOVE_ALIAS);
    expect(patch).toContainEqual(REMOVE_USERNAME);
  });

  it('keeps them with the type immutable paths, and still removes AutoVerifiedAttributes', () => {
    const patch = withUndeclaredEmptyMembersRemoved(
      [TAGS],
      TEMPLATE,
      LIVE,
      removableMembersOf(POOL_SCHEMA, immutablePathsBeyondSchema(TYPE))
    );
    expect(patch).toEqual([TAGS, REMOVE_AUTO_VERIFIED]);
  });

  it('guards a member below an immutable path too (UsernameConfiguration)', () => {
    const removable = removableMembersOf(POOL_SCHEMA, [['UsernameConfiguration']]);
    expect(removable(['UsernameConfiguration', 'CaseSensitive'])).toBe(false);
    expect(removable(['AutoVerifiedAttributes'])).toBe(true);
  });
});

describe('CloudControlProvider.update of a CC-recorded user pool, Tags only (go-to-k/cdkd#8145)', () => {
  const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
  const sentPatches = (): JsonPatchOp[][] =>
    mockCloudControlSend.mock.calls
      .map(([c]) => c as { input: { PatchDocument?: string } })
      .filter((c) => commandName(c) === 'UpdateResourceCommand')
      .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);

  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearReadOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    clearRemovableMembersCache();
    mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify(POOL_SCHEMA) });
    mockCloudControlSend.mockImplementation((cmd: { input: { PatchDocument?: string } }) => {
      switch (commandName(cmd)) {
        case 'UpdateResourceCommand':
          return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
        case 'GetResourceRequestStatusCommand':
          return Promise.resolve({
            ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'p1', ResourceModel: JSON.stringify(LIVE) },
          });
        case 'GetResourceCommand':
          return Promise.resolve({
            ResourceDescription: { Identifier: 'p1', Properties: JSON.stringify(LIVE) },
          });
        default:
          return Promise.resolve({});
      }
    });
  });

  it('sends the Tags change without removing AliasAttributes or UsernameAttributes', async () => {
    await new CloudControlProvider().update(
      'UserPool',
      'p1',
      TYPE,
      { UserPoolTags: { 'cdkd-phase': 'b' } },
      TEMPLATE
    );
    const [patch, ...rest] = sentPatches();
    expect(rest).toEqual([]);
    expect(patch).toEqual([
      { op: 'add', path: '/UserPoolTags', value: { 'cdkd-phase': 'b' } },
      REMOVE_AUTO_VERIFIED,
    ]);
  });
});

describe('a refusal naming an up-front removal re-sends without it (go-to-k/cdkd#8145)', () => {
  const ALL = () => Promise.resolve(() => true);
  const live = { Other: 1, Foo: [], Bar: '', Baz: [] };
  const CHANGE: JsonPatchOp = { op: 'replace', path: '/Other', value: 2 };
  // The handler's FAILED event, as cloud-control/wait.ts throws it.
  const refused = (name: string, logicalId = 'X') =>
    Object.assign(
      new Error(
        `UPDATE failed for ${logicalId}: Invalid request provided: Updates are not allowed for property - ${name}.`
      ),
      { name: 'CloudControlOperationFailedError', ccOperation: 'UPDATE' }
    );

  async function run(
    failures: Array<(ops: readonly JsonPatchOp[]) => Error | undefined>,
    removable: () => Promise<(tokens: readonly string[]) => boolean> = ALL
  ) {
    const sends: Array<readonly JsonPatchOp[]> = [];
    const onRemovalRefused = vi.fn();
    const onRetry = vi.fn();
    const result = sendWithEmptyKeyRetry({
      patch: [CHANGE],
      desired: { Other: 2 },
      removable,
      send: (ops) => {
        sends.push(ops);
        const fail = failures[sends.length - 1]?.(ops);
        return fail === undefined ? Promise.resolve('ok') : Promise.reject(fail);
      },
      readLiveModel: () => Promise.resolve(live),
      onRetry,
      onRemovalRefused,
    });
    return { result, sends, onRemovalRefused, onRetry };
  }

  it('drops the named removal and keeps the others', async () => {
    const { result, sends, onRemovalRefused } = await run([() => refused('Foo')]);
    await expect(result).resolves.toBe('ok');
    expect(sends).toEqual([
      [CHANGE, { op: 'remove', path: '/Foo' }, { op: 'remove', path: '/Bar' }, { op: 'remove', path: '/Baz' }],
      [CHANGE, { op: 'remove', path: '/Bar' }, { op: 'remove', path: '/Baz' }],
    ]);
    expect(onRemovalRefused).toHaveBeenCalledWith(['/Foo']);
  });

  it('matches the service API camelCase spelling, and repeats per named member', async () => {
    const { result, sends } = await run([() => refused('foo'), () => refused('Baz')]);
    await expect(result).resolves.toBe('ok');
    expect(sends.at(-1)).toEqual([CHANGE, { op: 'remove', path: '/Bar' }]);
    expect(sends).toHaveLength(3);
  });

  it('names no removal on a whole-word miss: one #8708 re-send keeps every empty member', async () => {
    const { result, sends, onRemovalRefused } = await run([() => refused('FooBar'), () => refused('FooBar')]);
    await expect(result).rejects.toThrow('FooBar');
    expect(sends).toEqual([[CHANGE, { op: 'remove', path: '/Foo' }, { op: 'remove', path: '/Bar' }, { op: 'remove', path: '/Baz' }], [CHANGE]]);
    expect(onRemovalRefused).not.toHaveBeenCalled();
  });

  it('propagates the refusal once every named removal is gone and it still fails', async () => {
    const { result, sends } = await run([() => refused('Foo'), () => refused('Foo'), () => refused('Foo')]);
    await expect(result).rejects.toThrow('Foo');
    // The third is #8708's re-send keeping every empty member.
    expect(sends).toHaveLength(3);
    expect(sends[2]).toEqual([CHANGE]);
  });

  it('matches a synchronous ValidationException, and an acronym-led name in API spelling', async () => {
    const sync = Object.assign(new Error('Invalid request: baz is immutable'), { name: 'ValidationException' });
    const { result, sends } = await run([() => sync]);
    await expect(result).resolves.toBe('ok');
    expect(sends[1]).not.toContainEqual({ op: 'remove', path: '/Baz' });
    const ipLive = { Other: 1, IPAddress: '' };
    const ipSends: Array<readonly JsonPatchOp[]> = [];
    await sendWithEmptyKeyRetry({
      patch: [CHANGE],
      desired: { Other: 2 },
      removable: ALL,
      send: (ops) => {
        ipSends.push(ops);
        return ipSends.length === 1 ? Promise.reject(refused('ipAddress')) : Promise.resolve('ok');
      },
      readLiveModel: () => Promise.resolve(ipLive),
      onRetry: vi.fn(),
    });
    expect(ipSends).toEqual([[CHANGE, { op: 'remove', path: '/IPAddress' }], [CHANGE]]);
  });

  it('never re-sends on a timeout, an abandoned wait, or a missing token naming a member', async () => {
    const own = [
      Object.assign(new Error('UPDATE timeout for Foo after 3600s'), { name: 'ProvisioningError' }),
      Object.assign(new Error('Failed to update resource Foo: No request token received'), {
        name: 'ProvisioningError',
      }),
      Object.assign(new Error('UPDATE of Foo interrupted; Foo may still run'), {
        name: 'CloudControlOperationFailedError',
        ccOperation: 'UPDATE',
      }),
    ];
    for (const error of own) {
      const { result, sends, onRemovalRefused } = await run([() => error]);
      await expect(result).rejects.toBe(error);
      expect(sends).toHaveLength(1);
      expect(onRemovalRefused).not.toHaveBeenCalled();
    }
  });

  it('never matches the logical id in the FAILED prefix', async () => {
    const { result, sends, onRemovalRefused } = await run([() => refused('SomethingElse', 'Foo'), () => refused('SomethingElse', 'Foo')]);
    await expect(result).rejects.toThrow('SomethingElse');
    expect(onRemovalRefused).not.toHaveBeenCalled();
    expect(sends.map((ops) => ops.some((op) => op.path === '/Foo'))).toEqual([true, false]);
  });

  it('hands the narrowed patch to the empty-member retry when the re-send is refused over an empty member', async () => {
    const liveQ = { ...live, Qux: [] };
    const sends: Array<readonly JsonPatchOp[]> = [];
    const onRetry = vi.fn();
    const emptyRefusal = Object.assign(
      new Error('Model validation failed (#/Qux: expected minimum item count: 1, found: 0)'),
      { name: 'ValidationException' }
    );
    const result = await sendWithEmptyKeyRetry({
      patch: [CHANGE],
      desired: { Other: 2 },
      // Qux is not removable up front (a member the schema does not name).
      removable: () => Promise.resolve((t: readonly string[]) => t[0] !== 'Qux'),
      send: (ops) => {
        sends.push(ops);
        if (sends.length === 1) return Promise.reject(refused('Foo'));
        if (sends.length === 2) return Promise.reject(emptyRefusal);
        return Promise.resolve('ok');
      },
      readLiveModel: () => Promise.resolve(liveQ),
      onRetry,
    });
    expect(result).toBe('ok');
    expect(onRetry).toHaveBeenCalledOnce();
    expect(sends).toHaveLength(3);
    expect(sends[2]).not.toContainEqual({ op: 'remove', path: '/Foo' });
    expect(sends[2]).toContainEqual({ op: 'remove', path: '/Qux' });
    expect(sends[2]).toContainEqual({ op: 'remove', path: '/Bar' });
  });

  it('never drops an op of the caller patch', async () => {
    const { result, sends } = await run([() => refused('Other'), () => refused('Other')]);
    await expect(result).rejects.toThrow('Other');
    expect(sends.map((ops) => ops[0])).toEqual([CHANGE, CHANGE]);
  });
});

describe('the immutable paths beyond the schema, population-wide (go-to-k/cdkd#8145)', () => {
  it('the Cognito row matches the SDK provider create-time-only properties', () => {
    const changed = createTimeOnlyChanges(
      { UsernameAttributes: ['email'], AliasAttributes: ['email'], UsernameConfiguration: { CaseSensitive: true } },
      { UsernameAttributes: ['phone_number'], AliasAttributes: ['phone_number'], UsernameConfiguration: { CaseSensitive: false } }
    );
    expect(CC_UPDATE_REFUSED_PATHS.get(TYPE)!.map((p) => p.join('.')).sort()).toEqual([...changed].sort());
  });

  it('every spec-replacement path, hand replacement property and refused path is never removable', () => {
    const registry = new ReplacementRulesRegistry();
    const types = new Set([
      ...SPEC_REPLACEMENT_PATHS.keys(),
      ...registry.rules.keys(),
      ...CC_UPDATE_REFUSED_PATHS.keys(),
    ]);
    const leaks: string[] = [];
    let checked = 0;
    for (const type of types) {
      const expected = [
        ...(SPEC_REPLACEMENT_PATHS.get(type) ?? []),
        ...[...(registry.rules.get(type)?.replacementProperties ?? [])].map((k) => [k]),
        ...(CC_UPDATE_REFUSED_PATHS.get(type) ?? []),
      ];
      // A schema naming every such path as an optional list member: only the
      // immutable guard can keep it.
      const properties: Record<string, unknown> = {};
      for (const path of expected) {
        let node = properties;
        path.forEach((token, i) => {
          if (i === path.length - 1) {
            node[token] ??= { type: 'array', items: { type: 'string' } };
          } else {
            const next = (node[token] ??= { type: 'object', properties: {} }) as {
              properties: Record<string, unknown>;
            };
            node = next.properties;
          }
        });
      }
      const removable = removableMembersOf({ properties }, immutablePathsBeyondSchema(type));
      for (const path of expected) {
        checked++;
        if (removable(path)) leaks.push(`${type} ${path.join('.')}`);
      }
    }
    expect(leaks).toEqual([]);
    expect(checked).toBeGreaterThan(50);
  });
});
