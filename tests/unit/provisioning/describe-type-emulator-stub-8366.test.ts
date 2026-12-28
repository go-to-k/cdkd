import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

/**
 * go-to-k/cdkd#8366: AWS Emulator answers `DescribeType` for a type its
 * registry knows with a STUB schema (`typeName`, a few attribute
 * `properties`, `sourceUrl`, sometimes `primaryIdentifier`). Read as a
 * registry schema, every absent key said "none": a create-only change was
 * planned in place, and the committed snapshots were never read. The shared
 * DescribeType call now reports a stub as the registry miss it amounts to, so
 * EVERY reader answers as it does for a type the emulator's registry lacks
 * (`TypeNotFoundException`, go-to-k/cdkd#6249). Against real AWS nothing
 * changes, and a full schema (one carrying `additionalProperties`) is read as
 * before under the emulator too.
 */

const mockCloudFormationSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudFormation: { send: mockCloudFormationSend } }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const sink = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...sink, child: () => sink }) };
});

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import {
  AwsEmulatorStubSchemaError,
  describeTypeRetryDelays,
  describeTypeWithThrottleRetry,
  hasNoRegistrySchema,
  isAwsEmulatorRegistryMiss,
  isAwsEmulatorStubSchema,
  resetAwsEmulatorRegistryMissReportForTests,
  scheduleDescribeType,
} from '../../../src/provisioning/describe-type.js';
import {
  cachedCreateOnlyPropertyPaths,
  clearCreateOnlyPropertiesCache,
  getCreateOnlyPropertyPaths,
  prefetchCreateOnlyPropertyPaths,
  withSpecReplacementPaths,
} from '../../../src/provisioning/create-only-properties.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import {
  clearWriteOnlyPropertiesCache,
  getSettledWriteOnlyPropertyPaths,
  getTopLevelKeysHoldingUnreadableCreateOnly,
  getTopLevelWriteOnlyProperties,
  isWriteOnlyEmulatorRegistryMissType,
  tryGetTopLevelWriteOnlyProperties,
} from '../../../src/provisioning/write-only-properties.js';
import {
  clearReadOnlyPropertiesCache,
  getReadOnlyPropertyPaths,
  getTopLevelAttributeNames,
  getTopLevelDeployAttributeNames,
  getTopLevelReadOnlyProperties,
  isAwsEmulatorRegistryMissType,
} from '../../../src/provisioning/read-only-properties.js';
import { clearStackTagTargetCache, getStackTagTarget } from '../../../src/provisioning/stack-tag-targets.js';
import { liveRegistrySchemaProperties } from '../../../src/provisioning/undeclared-properties.js';
import { liveRegistryClosedObjects } from '../../../src/provisioning/nested-undeclared-properties.js';
import {
  clearRemovableMembersCache,
  schemaRemovableMembers,
} from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import {
  clearPrimaryIdentifierCache,
  getPrimaryIdentifierFields,
} from '../../../src/provisioning/cc-import-identifier.js';
import { fetchPrimaryIdentifier } from '../../../src/cli/commands/export/type-schema.js';
import { setAwsEndpointOverrideSource } from '../../../src/utils/aws-client-defaults.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

const EMULATOR = (): { endpoint: string } => ({ endpoint: 'https://127.0.0.1:9591' });

/** The two stub shapes measured on AWS Emulator 1.0.1237, verbatim but for the type. */
const stubSchema = (typeName: string, withPrimaryIdentifier: boolean): string =>
  JSON.stringify({
    $schema:
      'https://schema.cloudformation.us-east-1.amazonaws.com/provider.definition.schema.v1.json',
    typeName,
    properties: { Arn: { type: 'string' } },
    ...(withPrimaryIdentifier && { primaryIdentifier: ['/properties/Arn'] }),
    sourceUrl: 'https://github.com/aws-cloudformation/aws-cloudformation-resource-providers.git',
  });

const typeNotFound = (typeName: string): Error =>
  Object.assign(new Error(`The type '${typeName}' cannot be found.`), {
    name: 'TypeNotFoundException',
    $metadata: { httpStatusCode: 404 },
  });

function clearAllCaches(): void {
  clearCreateOnlyPropertiesCache();
  clearWriteOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  clearStackTagTargetCache();
  clearRemovableMembersCache();
  clearPrimaryIdentifierCache();
  resetAwsEmulatorRegistryMissReportForTests();
}

beforeEach(() => {
  mockCloudFormationSend.mockReset();
  describeTypeRetryDelays.sleep = () => Promise.resolve();
  clearAllCaches();
});
afterEach(() => {
  setAwsEndpointOverrideSource(undefined);
  describeTypeRetryDelays.sleep = undefined;
});

describe('isAwsEmulatorStubSchema (go-to-k/cdkd#8366)', () => {
  it('is a stub under the emulator only when the schema lacks additionalProperties', () => {
    setAwsEndpointOverrideSource(EMULATOR);
    expect(isAwsEmulatorStubSchema(stubSchema('AWS::SQS::Queue', true))).toBe(true);
    expect(isAwsEmulatorStubSchema(stubSchema('AWS::Logs::LogGroup', false))).toBe(true);
    // A full schema of a type with no create-only property omits that key too.
    expect(
      isAwsEmulatorStubSchema(
        JSON.stringify({ typeName: 'AWS::ApiGateway::RestApi', additionalProperties: false })
      )
    ).toBe(false);
    // Left to the reader, as before: no Schema, an unparsable one, a non-object.
    expect(isAwsEmulatorStubSchema(undefined)).toBe(false);
    expect(isAwsEmulatorStubSchema('{not json')).toBe(false);
    expect(isAwsEmulatorStubSchema('[]')).toBe(false);
  });

  it('is never a stub against real AWS', () => {
    expect(isAwsEmulatorStubSchema(stubSchema('AWS::SQS::Queue', true))).toBe(false);
  });
});

/**
 * `AWS::ApiGateway::Account` as real AWS's `DescribeType` returns it (us-east-1,
 * verbatim): a type with no create-only property, so no `createOnlyProperties`
 * key. Every one of the 1,955 schemas in the public registry bundle carries
 * `additionalProperties` (241 of them no `createOnlyProperties`).
 */
const REAL_SCHEMA_WITHOUT_CREATE_ONLY = JSON.stringify({
  sourceUrl: 'https://github.com/aws-cloudformation/aws-cloudformation-resource-providers-apigateway',
  tagging: { taggable: false },
  handlers: {
    read: { permissions: ['apigateway:GET'] },
    create: { permissions: ['apigateway:PATCH', 'iam:GetRole', 'iam:PassRole'] },
    update: { permissions: ['apigateway:PATCH', 'iam:GetRole', 'iam:PassRole'] },
    delete: { permissions: ['apigateway:GET'] },
  },
  typeName: 'AWS::ApiGateway::Account',
  readOnlyProperties: ['/properties/Id'],
  description: 'The ``AWS::ApiGateway::Account`` resource specifies the IAM role that Amazon API Gateway uses to write API logs to Amazon CloudWatch Logs.',
  additionalProperties: false,
  primaryIdentifier: ['/properties/Id'],
  properties: {
    Id: { description: '', type: 'string' },
    CloudWatchRoleArn: { description: '', type: 'string' },
  },
});

describe('a real-AWS schema is never a stub (go-to-k/cdkd#8366)', () => {
  it.each([false, true])(
    'reads a real schema with no createOnlyProperties as none (emulator %s)',
    async (emulator) => {
      if (emulator) setAwsEndpointOverrideSource(EMULATOR);
      expect(isAwsEmulatorStubSchema(REAL_SCHEMA_WITHOUT_CREATE_ONLY)).toBe(false);
      mockCloudFormationSend.mockResolvedValue({ Schema: REAL_SCHEMA_WITHOUT_CREATE_ONLY });
      await expect(describeTypeWithThrottleRetry('AWS::ApiGateway::Account')).resolves.toEqual({
        Schema: REAL_SCHEMA_WITHOUT_CREATE_ONLY,
      });
      expect(await getCreateOnlyPropertyPaths('AWS::ApiGateway::Account')).toEqual(
        withSpecReplacementPaths('AWS::ApiGateway::Account', [])
      );
      expect([...((await getTopLevelReadOnlyProperties('AWS::ApiGateway::Account')) ?? [])]).toEqual(['Id']);
      expect(isAwsEmulatorRegistryMissType('AWS::ApiGateway::Account')).toBe(false);
    }
  );

  it('under the emulator, every type the snapshot records with no create-only path reads a full schema as none', async () => {
    setAwsEndpointOverrideSource(EMULATOR);
    const none = [...CREATE_ONLY_PATHS_SNAPSHOT]
      .filter(([type, paths]) => paths.length === 0 && !hasNoRegistrySchema(type))
      .map(([type]) => type);
    // A literal floor, not read from the population it guards.
    expect(none.length).toBeGreaterThanOrEqual(150);
    mockCloudFormationSend.mockImplementation(async (cmd: { input: { TypeName: string } }) => ({
      Schema: JSON.stringify({
        ...(JSON.parse(REAL_SCHEMA_WITHOUT_CREATE_ONLY) as object),
        typeName: cmd.input.TypeName,
      }),
    }));
    const mismatched: string[] = [];
    for (const type of none) {
      const paths = await getCreateOnlyPropertyPaths(type);
      if (JSON.stringify(paths) !== JSON.stringify(withSpecReplacementPaths(type, [])))
        mismatched.push(type);
    }
    expect(mismatched).toEqual([]);
  });
});

describe('the shared DescribeType call reports a stub as a registry miss (go-to-k/cdkd#8366)', () => {
  it.each([true, false])(
    'rejects a stub (primaryIdentifier %s) under the emulator, once, as an emulator registry miss',
    async (withPrimaryIdentifier) => {
      setAwsEndpointOverrideSource(EMULATOR);
      mockCloudFormationSend.mockResolvedValue({
        Schema: stubSchema('AWS::Events::EventBus', withPrimaryIdentifier),
      });
      const error = await describeTypeWithThrottleRetry('AWS::Events::EventBus').catch(
        (e: unknown) => e
      );
      expect(error).toBeInstanceOf(AwsEmulatorStubSchemaError);
      expect(isAwsEmulatorRegistryMiss(error)).toBe(true);
      // An answer, never retried.
      expect(mockCloudFormationSend).toHaveBeenCalledTimes(1);
      // The background variant rejects the same way.
      mockCloudFormationSend.mockClear();
      const background = await scheduleDescribeType('AWS::Events::EventBus', {
        background: true,
      }).promise.catch((e: unknown) => e);
      expect(background).toBeInstanceOf(AwsEmulatorStubSchemaError);
    }
  );

  it('passes the same body through against real AWS', async () => {
    const body = stubSchema('AWS::Events::EventBus', false);
    mockCloudFormationSend.mockResolvedValue({ Schema: body });
    await expect(describeTypeWithThrottleRetry('AWS::Events::EventBus')).resolves.toEqual({
      Schema: body,
    });
  });
});

describe('every registry type: a stub answers the committed create-only snapshot (go-to-k/cdkd#8366)', () => {
  // A type with no registry entry never reaches DescribeType.
  const types = [...CREATE_ONLY_PATHS_SNAPSHOT.keys()].filter((type) => !hasNoRegistrySchema(type));

  it('covers the whole committed snapshot', () => {
    // A literal floor, not read from the population it guards.
    expect(types.length).toBeGreaterThanOrEqual(1500);
  });

  it('under the emulator, each type answers its snapshot paths, the TypeNotFoundException answer', async () => {
    setAwsEndpointOverrideSource(EMULATOR);
    mockCloudFormationSend.mockImplementation(async (cmd: { input: { TypeName: string } }) => ({
      Schema: stubSchema(cmd.input.TypeName, false),
    }));
    const mismatched: string[] = [];
    for (const type of types) {
      const paths = await getCreateOnlyPropertyPaths(type);
      const expected = withSpecReplacementPaths(type, CREATE_ONLY_PATHS_SNAPSHOT.get(type)!);
      if (JSON.stringify(paths) !== JSON.stringify(expected)) mismatched.push(type);
    }
    expect(mismatched).toEqual([]);
  });

  it('against real AWS, the same body still reads as no create-only path', async () => {
    mockCloudFormationSend.mockImplementation(async (cmd: { input: { TypeName: string } }) => ({
      Schema: stubSchema(cmd.input.TypeName, false),
    }));
    const mismatched: string[] = [];
    for (const type of types) {
      const paths = await getCreateOnlyPropertyPaths(type);
      if (JSON.stringify(paths) !== JSON.stringify(withSpecReplacementPaths(type, [])))
        mismatched.push(type);
    }
    expect(mismatched).toEqual([]);
  });

  it('under the emulator, a full schema with no createOnlyProperties is still read as none', async () => {
    setAwsEndpointOverrideSource(EMULATOR);
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({ typeName: 'AWS::SQS::Queue', additionalProperties: false }),
    });
    expect(await getCreateOnlyPropertyPaths('AWS::SQS::Queue')).toEqual(
      withSpecReplacementPaths('AWS::SQS::Queue', [])
    );
  });

  it('a prefetched stub leaves the snapshot answer to the reader that adds no call', async () => {
    setAwsEndpointOverrideSource(EMULATOR);
    mockCloudFormationSend.mockResolvedValue({ Schema: stubSchema('AWS::Events::EventBus', false) });
    const prefetch = prefetchCreateOnlyPropertyPaths(['AWS::Events::EventBus']);
    await getCreateOnlyPropertyPaths('AWS::Events::EventBus');
    prefetch.cancel();
    expect(await cachedCreateOnlyPropertyPaths('AWS::Events::EventBus')).toEqual([['Name']]);
  });
});

/**
 * Each reader of the shared call, driven through its own entry point: the
 * stub's answer must be the answer for a type the emulator's registry lacks.
 */
const READERS: ReadonlyArray<readonly [string, (type: string) => Promise<unknown>]> = [
  ['getCreateOnlyPropertyPaths', (t) => getCreateOnlyPropertyPaths(t)],
  ['getTopLevelWriteOnlyProperties', async (t) => [...(await getTopLevelWriteOnlyProperties(t))]],
  [
    'tryGetTopLevelWriteOnlyProperties',
    async (t) => {
      const names = await tryGetTopLevelWriteOnlyProperties(t);
      return {
        names: names && [...names],
        miss: isWriteOnlyEmulatorRegistryMissType(t),
        paths: getSettledWriteOnlyPropertyPaths(t),
        unreadable: [...getTopLevelKeysHoldingUnreadableCreateOnly(t, { Name: 'x' })],
      };
    },
  ],
  [
    'getTopLevelReadOnlyProperties',
    async (t) => {
      const names = await getTopLevelReadOnlyProperties(t);
      return { names: names && [...names], miss: isAwsEmulatorRegistryMissType(t) };
    },
  ],
  ['getReadOnlyPropertyPaths', (t) => getReadOnlyPropertyPaths(t)],
  ['getTopLevelAttributeNames', async (t) => [...((await getTopLevelAttributeNames(t)) ?? [])]],
  [
    'getTopLevelDeployAttributeNames',
    async (t) => {
      const names = await getTopLevelDeployAttributeNames(t);
      return names && [...names];
    },
  ],
  ['getStackTagTarget', (t) => getStackTagTarget(t)],
  [
    'liveRegistrySchemaProperties',
    async (t) => {
      const names = await liveRegistrySchemaProperties(t);
      return names && [...names];
    },
  ],
  ['liveRegistryClosedObjects', (t) => liveRegistryClosedObjects(t)],
  ['schemaRemovableMembers', async (t) => (await schemaRemovableMembers(t)) === undefined],
  ['getPrimaryIdentifierFields', (t) => getPrimaryIdentifierFields(t)],
  [
    'fetchPrimaryIdentifier (cdkd export)',
    (t) =>
      fetchPrimaryIdentifier(t, { send: mockCloudFormationSend } as unknown as Parameters<
        typeof fetchPrimaryIdentifier
      >[1]),
  ],
];

describe('every DescribeType reader answers a stub as a registry miss (go-to-k/cdkd#8366)', () => {
  const TYPES = [
    'AWS::Events::EventBus',
    'AWS::SQS::Queue',
    'AWS::DirectoryService::SimpleAD',
    'AWS::Events::Connection',
  ];

  it.each(READERS.flatMap(([name, read]) => TYPES.map((type) => [name, type, read] as const)))(
    '%s(%s)',
    async (_name, type, read) => {
      setAwsEndpointOverrideSource(EMULATOR);
      mockCloudFormationSend.mockImplementation(async () => {
        throw typeNotFound(type);
      });
      // A reader that refuses (cdkd export with no offline identifier) refuses alike.
      const settle = (t: string) =>
        read(t).then(
          (value) => ({ value }),
          (error: unknown) => ({ refused: String(error) })
        );
      const miss = await settle(type);
      clearAllCaches();
      mockCloudFormationSend.mockReset();
      mockCloudFormationSend.mockResolvedValue({ Schema: stubSchema(type, true) });
      const stub = await settle(type);
      expect(mockCloudFormationSend).toHaveBeenCalled();
      expect(stub).toEqual(miss);
    }
  );
});

describe('stack tags under the emulator (go-to-k/cdkd#8366)', () => {
  it('names the emulator, not a missing permission, for a type the snapshot cannot answer', async () => {
    setAwsEndpointOverrideSource(EMULATOR);
    mockCloudFormationSend.mockResolvedValue({ Schema: stubSchema('AWS::Not::InTheSnapshot', false) });
    const target = await getStackTagTarget('AWS::Not::InTheSnapshot');
    expect(target).toMatchObject({ kind: 'unknown', fromRecord: '*Tags' });
    const { reason } = target as { reason: string };
    expect(reason).toContain("AWS Emulator's CloudFormation registry");
    expect(reason).not.toContain('Grant');
  });

  it('keeps the Grant remedy against real AWS', async () => {
    mockCloudFormationSend.mockRejectedValue(
      Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' })
    );
    const target = await getStackTagTarget('AWS::Not::InTheSnapshot');
    expect(JSON.stringify(target)).toContain('Grant cloudformation:DescribeType');
  });
});

describe('DiffCalculator under the emulator (go-to-k/cdkd#8366)', () => {
  const state = (): StackState => ({
    version: 1,
    stackName: 'TestStack',
    resources: {
      Bus: {
        physicalId: 'stack-bus-a',
        resourceType: 'AWS::Events::EventBus',
        properties: { Name: 'stack-bus-a' },
      },
    },
    outputs: {},
    lastModified: 0,
  });
  const template: CloudFormationTemplate = {
    Resources: { Bus: { Type: 'AWS::Events::EventBus', Properties: { Name: 'stack-bus-b' } } },
  };
  const nameChange = async () =>
    (
      await new DiffCalculator().calculateDiff(state(), template, async (value: unknown) => value)
    )
      .get('Bus')
      ?.propertyChanges?.find((pc) => pc.path === 'Name');

  it('plans a renamed event bus (no hand rule) as a replacement from a stub schema', async () => {
    setAwsEndpointOverrideSource(EMULATOR);
    mockCloudFormationSend.mockResolvedValue({ Schema: stubSchema('AWS::Events::EventBus', false) });
    expect((await nameChange())?.requiresReplacement).toBe(true);
  });

  it('against real AWS, a live schema decides as before', async () => {
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({
        typeName: 'AWS::Events::EventBus',
        additionalProperties: false,
        createOnlyProperties: ['/properties/Name'],
      }),
    });
    expect((await nameChange())?.requiresReplacement).toBe(true);
    clearAllCaches();
    // A type AWS publishes with no createOnlyProperties stays in place: no
    // snapshot is consulted, so a stale one cannot add a replacement.
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({ typeName: 'AWS::Events::EventBus', additionalProperties: false }),
    });
    expect((await nameChange())?.requiresReplacement).toBe(false);
  });
});

describe('read-only and write-only answers for an emulator miss come from the snapshot (go-to-k/cdkd#8366)', () => {
  it.each(['stub', 'TypeNotFoundException'])(
    'certifies the snapshot read-only names once per run (%s)',
    async (kind) => {
      setAwsEndpointOverrideSource(EMULATOR);
      const type = 'AWS::StepFunctions::Activity';
      if (kind === 'stub') {
        mockCloudFormationSend.mockResolvedValue({ Schema: stubSchema(type, true) });
      } else {
        mockCloudFormationSend.mockRejectedValue(typeNotFound(type));
      }
      expect([...((await getTopLevelReadOnlyProperties(type)) ?? [])].sort()).toEqual(['Arn']);
      // `Name` is also a writable GetAtt attribute: the import keeps it clear.
      expect([...((await getTopLevelAttributeNames(type)) ?? [])]).toContain('Name');
      await getReadOnlyPropertyPaths(type);
      expect(mockCloudFormationSend).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['stub', 'TypeNotFoundException'])(
    'answers the snapshot write-only names to the diff (%s)',
    async (kind) => {
      setAwsEndpointOverrideSource(EMULATOR);
      const type = 'AWS::DirectoryService::SimpleAD';
      if (kind === 'stub') {
        mockCloudFormationSend.mockResolvedValue({ Schema: stubSchema(type, false) });
      } else {
        mockCloudFormationSend.mockRejectedValue(typeNotFound(type));
      }
      expect([...((await tryGetTopLevelWriteOnlyProperties(type)) ?? [])]).toContain('Password');
      // The Cloud Control update keeps #6249's minimal patch.
      expect([...(await getTopLevelWriteOnlyProperties(type))]).toEqual([]);
    }
  );

  it('replaces an event bus whose Name follows a replaced resource attribute', async () => {
    setAwsEndpointOverrideSource(EMULATOR);
    mockCloudFormationSend.mockImplementation(async (cmd: { input: { TypeName: string } }) => ({
      Schema: stubSchema(cmd.input.TypeName, false),
    }));
    const state: StackState = {
      version: 1,
      stackName: 'TestStack',
      resources: {
        Cr: {
          physicalId: 'cr-1',
          resourceType: 'Custom::Thing',
          properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h', Seed: 'a' },
          attributes: { Text: 'bus-a' },
        },
        Bus: {
          physicalId: 'bus-a',
          resourceType: 'AWS::Events::EventBus',
          properties: { Name: 'bus-a' },
        },
      },
      outputs: {},
      lastModified: 0,
    };
    const template: CloudFormationTemplate = {
      Resources: {
        Cr: {
          Type: 'Custom::Thing',
          Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h', Seed: 'b' },
        },
        Bus: { Type: 'AWS::Events::EventBus', Properties: { Name: { 'Fn::GetAtt': ['Cr', 'Text'] } } },
      },
    };
    const resolve = async (value: unknown): Promise<unknown> => {
      if (value !== null && typeof value === 'object' && 'Fn::GetAtt' in value) {
        const [id, attr] = (value as { 'Fn::GetAtt': [string, string] })['Fn::GetAtt'];
        const found = state.resources[id]?.attributes?.[attr];
        if (found === undefined) throw new Error('unresolved');
        return found;
      }
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) out[k] = await resolve(v);
        return out;
      }
      return value;
    };
    const changes = await new DiffCalculator().calculateDiff(state, template, resolve);
    const pc = changes.get('Bus')?.propertyChanges?.find((c) => c.path === 'Name');
    expect(pc?.inPlacePropagated).toBe(true);
    expect(pc?.requiresReplacement).toBe(true);
  });
});
