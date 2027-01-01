/**
 * go-to-k/cdkd#9320: every entry point that resolves a nested child's `AWS::StackName`,
 * `${AWS::StackName}` inside `Fn::Sub` or `AWS::StackId` serves the one helper's value,
 * CloudFormation's `<Parent>-<LogicalId>-<SUFFIX>`, never the `<Parent>~<LogicalId>` record name.
 * Each row drives the entry point's own input selection over a child and a grandchild.
 * go-to-k/cdkd#9363: a stack migrated from CloudFormation, root or child, keeps its CloudFormation
 * StackId.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/deployment/intrinsic-resolver/account-drain.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../../src/deployment/intrinsic-resolver/account-drain.js')
  >()),
  getAccountInfo: vi.fn(async () => ({
    accountId: '123456789012',
    partition: 'aws',
    region: 'us-east-1',
  })),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async () => ({ SecretString: JSON.stringify({ pw: 'scrub-9363-secret-plaintext-value' }) }),
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));

vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FakeSecretsManagerClient {
    readonly config = { region: () => Promise.resolve('us-east-1') };
    constructor(_config?: unknown) {}
    async send(): Promise<unknown> {
      return { SecretString: JSON.stringify({ pw: 'scrub-9363-secret-plaintext-value' }) };
    }
    destroy(): void {}
  }
  return { ...actual, SecretsManagerClient: FakeSecretsManagerClient };
});

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: async () => {
        throw Object.assign(new Error('not in this test'), { name: 'TypeNotFoundException' });
      },
    })),
  };
});

const localRecords = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('../../../src/cli/commands/local-state-loader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cli/commands/local-state-loader.js')>()),
  loadStateForStack: vi.fn(async (name: string) =>
    Object.hasOwn(localRecords.current, name)
      ? { state: structuredClone(localRecords.current[name]), region: 'us-east-1' }
      : undefined
  ),
}));

const { IntrinsicFunctionResolver, resetAccountInfoCache } = await import(
  '../../../src/deployment/intrinsic-function-resolver.js'
);
const { buildResolverContext } = await import(
  '../../../src/deployment/deploy-engine/resolver-context.js'
);
const { earlierSentOf } = await import('../../../src/deployment/deploy-engine/earlier-run.js');
const { engineResolvedStackName, engineRunIdentity } = await import(
  '../../../src/deployment/deploy-engine/resolved-stack-name.js'
);
const { customResourceStackIdFor } = await import(
  '../../../src/deployment/deploy-engine/custom-resource-stack-id.js'
);
const { resolvedParentStackNameOf } = await import(
  '../../../src/provisioning/providers/nested-stack/shared.js'
);
const { computeStackDiff } = await import('../../../src/cli/commands/diff-recursive.js');
const { resolveChildStackParameters } = await import(
  '../../../src/cli/commands/diff-recursive/child-parameters.js'
);
const { DiffCalculator } = await import('../../../src/analyzer/diff-calculator.js');
const { buildResolvedParametersPerStack } = await import(
  '../../../src/cli/commands/export/parameters.js'
);
const { cdkd2cfnStackName } = await import('../../../src/cli/commands/export/stack-tree.js');
const { resolveImportedProperties } = await import('../../../src/cli/commands/import.js');
const { TemplateNoEchoReresolver } = await import(
  '../../../src/deployment/noecho-delete-reresolution.js'
);
const { S3LocalStateProvider, deployedNestedStackNameOf } = await import(
  '../../../src/local/s3-local-state-provider.js'
);
const { getLogger } = await import('../../../src/utils/logger.js');
const { isMarkedNonRetryable } = await import('../../../src/deployment/retryable-errors.js');
const { resolvedStackNameFrom, resolvedStackNameOf, stateRecordReader, UnresolvedNestedStackNameError } =
  await import(
  '../../../src/state/nested-stack-name.js'
);
const { stackIdTailOf } = await import('../../../src/state/stack-id-tail.js');
const { recordImportedOutputs } = await import('../../../src/cli/commands/import/outputs.js');
const { bindParametersAndConditions } = await import(
  '../../../src/cli/commands/diff-recursive/parameters-conditions.js'
);
const { scrubStack } = await import('../../../src/cli/commands/scrub.js');
const { stackNameResolverFor } = await import('../../../src/state/nested-stack-name.js');

import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { ResolverContextDeps } from '../../../src/deployment/deploy-engine/resolver-context.js';
import type { CdkdStateStackTree } from '../../../src/cli/commands/export/render.js';

const REGION = 'us-east-1';
// Pinned, not derived through the helper under test: each entry point must serve the recorded name.
const MIGRATED_NAMES: Record<string, string> = {
  'Root~Mig': 'Root-Mig-1A2B3C4D5E6F7',
  'Root~Mig~Leaf': 'Root-Mig-1A2B3C4D5E6F7-Leaf-QWERTY123456',
};
// Pinned: each entry point must serve the recorded CloudFormation StackId whole, under another
// name too (a root migrated with `--migrate-from-cloudformation <name>`, #9363).
const MIGRATED_IDS: Record<string, string> = {
  Root: 'arn:aws:cloudformation:us-east-1:123456789012:stack/CfnRoot/0a1b2c3d-1111-4222-8333-444455556666',
  'Root~Mig': `arn:aws:cloudformation:us-east-1:123456789012:stack/${MIGRATED_NAMES['Root~Mig']}/1b2c3d4e-2222-4333-8444-555566667777`,
  'Root~Mig~Leaf': `arn:aws:cloudformation:us-east-1:123456789012:stack/${MIGRATED_NAMES['Root~Mig~Leaf']}/2c3d4e5f-3333-4444-8555-666677778888`,
};
const RECORDS: Record<string, StackState> = {
  Root: stateOf('Root', {
    stackInstanceId: '99999999-8888-4777-8666-555555555555',
    stackIdFromInstance: true,
    migratedStackId: MIGRATED_IDS['Root'],
  }),
  'Root~Kid': stateOf('Root~Kid', {
    stackInstanceId: '11111111-2222-4333-8444-555555555555',
    stackIdFromInstance: true,
    parentStack: 'Root',
    parentLogicalId: 'Kid',
    parentRegion: REGION,
  }),
  'Root~Kid~Grand': stateOf('Root~Kid~Grand', {
    stackInstanceId: '66666666-7777-4888-9999-aaaaaaaaaaaa',
    stackIdFromInstance: true,
    parentStack: 'Root~Kid',
    parentLogicalId: 'Grand',
    parentRegion: REGION,
  }),
  // go-to-k/cdkd#9357: migrated from CloudFormation, so each keeps its CloudFormation name; a child
  // added after the migration derives its name under the migrated one.
  'Root~Mig': stateOf('Root~Mig', {
    stackInstanceId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
    stackIdFromInstance: true,
    migratedStackName: MIGRATED_NAMES['Root~Mig'],
    migratedStackId: MIGRATED_IDS['Root~Mig'],
    parentStack: 'Root',
    parentLogicalId: 'Mig',
    parentRegion: REGION,
  }),
  'Root~Mig~Leaf': stateOf('Root~Mig~Leaf', {
    stackInstanceId: 'cccccccc-dddd-4eee-8fff-000000000000',
    stackIdFromInstance: true,
    migratedStackName: MIGRATED_NAMES['Root~Mig~Leaf'],
    migratedStackId: MIGRATED_IDS['Root~Mig~Leaf'],
    parentStack: 'Root~Mig',
    parentLogicalId: 'Leaf',
    parentRegion: REGION,
  }),
  'Root~Mig~New': stateOf('Root~Mig~New', {
    stackInstanceId: 'dddddddd-eeee-4fff-8000-111111111111',
    stackIdFromInstance: true,
    parentStack: 'Root~Mig',
    parentLogicalId: 'New',
    parentRegion: REGION,
  }),
};
const NESTED = [
  'Root~Kid',
  'Root~Kid~Grand',
  'Root~Mig',
  'Root~Mig~Leaf',
  'Root~Mig~New',
] as const;
const ROWS = ['Root', ...NESTED] as const;

function stateOf(stackName: string, extra: Partial<StackState>): StackState {
  return {
    version: 16,
    stackName,
    region: REGION,
    resources: {},
    outputs: {},
    lastModified: 0,
    ...extra,
  } as StackState;
}

const recordOf = (name: string): StackState | undefined => RECORDS[name];
const expectedName = (recordName: string): string =>
  MIGRATED_NAMES[recordName] ?? resolvedStackNameFrom(recordName, recordOf);
const expectedId = (recordName: string): string =>
  MIGRATED_IDS[recordName] ??
  `arn:aws:cloudformation:${REGION}:123456789012:stack/${expectedName(recordName)}/${stackIdTailOf(RECORDS[recordName], recordName)}`;

const backend = {
  getState: async (name: string) =>
    Object.hasOwn(RECORDS, name) ? { state: structuredClone(RECORDS[name]) } : null,
} as unknown as S3StateBackend;

const NAME = { Ref: 'AWS::StackName' };
const SCRUB_SECRET = 'scrub-9363-secret-plaintext-value';
const SCRUB_REF = '{{resolve:secretsmanager:db9363:SecretString:pw::}}';
const SUB = { 'Fn::Sub': '/${AWS::StackName}/p' };
const ID = { Ref: 'AWS::StackId' };

/** The engine's own chain: each child's parent name comes from the engine above it. */
function engineChainName(recordName: string): string | undefined {
  const parts = recordName.split('~');
  let resolved: string | undefined = parts[0]!;
  for (let i = 1; i < parts.length; i++) {
    const parentResolved: string | undefined = resolved;
    const name = parts.slice(0, i + 1).join('~');
    resolved = engineResolvedStackName(
      {
        parentStack: parts.slice(0, i).join('~'),
        parentLogicalId: parts[i]!,
        parentRegion: REGION,
        parentResolvedStackName: () => parentResolved,
      },
      // What deploy-flow hands it: the run's identity over the loaded record.
      engineRunIdentity(RECORDS[name]!, undefined),
      name
    );
  }
  return resolved;
}

function engineDeps(
  recordName: string,
  runResolvedStackName: () => (() => string | undefined) | undefined
): ResolverContextDeps {
  return {
    options: {},
    stateBackend: backend,
    resolver: new IntrinsicFunctionResolver(REGION),
    secretsRun: () => ({ perResourceSecrets: new Map() }),
    noEchoRun: () => ({
      heldReferences: { own: new Map(), texts: new Map(), secure: new Set() },
    }),
    healBaseline: () => ({}),
    attributeHealer: () => ({}),
    recordedImports: () => [],
    recordedOutputReads: () => [],
    runProducerRegionEvidence: () => undefined,
    runStackIdTail: () => () => stackIdTailOf(RECORDS[recordName], recordName),
    runResolvedStackName,
    signalReceiverStackId: () => undefined,
  } as unknown as ResolverContextDeps;
}

/** Each entry point reports the fields it resolves; a field it never resolves is left out. */
type Resolved = { name?: unknown; sub?: unknown; id?: unknown };

const ENTRY_POINTS: Record<string, (recordName: string) => Promise<Resolved>> = {
  'deploy engine earlier-run comparison (earlierSentOf)': async (recordName) => {
    // earlier-run.ts binds its run as Object.create(engine): the name is read off the prototype.
    const engine = {
      resolver: new IntrinsicFunctionResolver(REGION),
      runResolvedStackName: () => engineChainName(recordName),
      resolverContextDeps(this: { runResolvedStackName: () => string | undefined }) {
        return engineDeps(recordName, () => this.runResolvedStackName);
      },
    };
    const run = { engine: Object.create(engine), parameterValues: {}, conditions: {}, template: { Resources: {} } };
    return {
      name: await earlierSentOf(run as never, {}, recordName, NAME),
      sub: await earlierSentOf(run as never, {}, recordName, SUB),
      id: await earlierSentOf(run as never, {}, recordName, ID),
    };
  },

  'deploy engine resolver context': async (recordName) => {
    const deps = {
      options: {},
      stateBackend: backend,
      resolver: new IntrinsicFunctionResolver(REGION),
      secretsRun: () => ({ perResourceSecrets: new Map() }),
      noEchoRun: () => ({
        heldReferences: { own: new Map(), texts: new Map(), secure: new Set() },
      }),
      healBaseline: () => ({}),
      attributeHealer: () => ({}),
      recordedImports: () => [],
      recordedOutputReads: () => [],
      runProducerRegionEvidence: () => undefined,
      runStackIdTail: () => () => stackIdTailOf(RECORDS[recordName], recordName),
      runResolvedStackName: () => () => engineChainName(recordName),
      signalReceiverStackId: () => undefined,
    } as unknown as ResolverContextDeps;
    const context = buildResolverContext(
      deps,
      { template: { Resources: {} }, resources: {} },
      recordName
    );
    const resolver = new IntrinsicFunctionResolver(REGION);
    return {
      name: await resolver.resolve(NAME, context),
      sub: await resolver.resolve(SUB, context),
      id: await resolver.resolve(ID, context),
    };
  },

  'deploy engine custom resource StackId': async (recordName) => {
    const engine = {
      resolver: new IntrinsicFunctionResolver(REGION),
      runStackIdTail: () => stackIdTailOf(RECORDS[recordName], recordName),
      runResolvedStackName: () => engineChainName(recordName),
      signalReceiverStackId: undefined,
    };
    const id = await customResourceStackIdFor(engine as never, 'Custom::Thing', recordName);
    return { id };
  },

  'cdkd diff (computeStackDiff)': async (recordName) => {
    const template = {
      Resources: {
        N: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: NAME } },
        S: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: SUB } },
        I: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: ID } },
      },
    } as unknown as CloudFormationTemplate;
    // The diff renders template values, so read the resolution through its verdict: a record
    // holding the helper's value is NO_CHANGE.
    const recorded = {
      N: expectedName(recordName),
      S: `/${expectedName(recordName)}/p`,
      I: expectedId(recordName),
    };
    const state = structuredClone(RECORDS[recordName]!);
    for (const [id, value] of Object.entries(recorded)) {
      state.resources[id] = {
        physicalId: id,
        resourceType: 'AWS::SSM::Parameter',
        properties: { Type: 'String', Value: value },
        attributes: {},
        dependencies: [],
      };
    }
    const result = await computeStackDiff(
      state,
      template,
      REGION,
      recordName,
      backend,
      new DiffCalculator()
    );
    const value = (id: keyof typeof recorded): unknown =>
      result.changes.get(id)?.changeType === 'NO_CHANGE'
        ? recorded[id]
        : result.changes.get(id)?.changeType;
    return { name: value('N'), sub: value('S'), id: value('I') };
  },

  'cdkd diff child parameters (parent is the nested record)': async (recordName) => {
    const row = {
      Type: 'AWS::CloudFormation::Stack',
      Properties: { Parameters: { N: NAME, S: SUB, I: ID } },
    };
    const parentTemplate = { Resources: { Next: row } } as unknown as CloudFormationTemplate;
    const params = await resolveChildStackParameters(
      row as never,
      parentTemplate,
      structuredClone(RECORDS[recordName]!),
      REGION,
      recordName,
      backend,
      undefined,
      undefined
    );
    return { name: params['N'], sub: params['S'], id: params['I'] };
  },

  'cdkd export child parameters (parent is the nested record)': async (recordName) => {
    const childName = `${recordName}~Next`;
    const parentTemplate = {
      Resources: {
        Next: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { Parameters: { N: NAME, S: SUB, I: ID } },
        },
      },
    };
    const chain = recordName.split('~');
    const names = chain.map((_, i) => chain.slice(0, i + 1).join('~'));
    const leaf: CdkdStateStackTree = {
      stackName: childName,
      region: REGION,
      state: {} as StackState,
      nestedChildren: new Map(),
    };
    let tree = leaf;
    for (const name of [...names].reverse()) {
      tree = {
        stackName: name,
        region: REGION,
        state: {} as StackState,
        nestedChildren: new Map([[tree.stackName.slice(name.length + 1), tree]]),
      };
    }
    const { paramsByCdkdName } = await buildResolvedParametersPerStack({
      rootStackName: 'Root',
      rootParameters: [],
      perStackNodes: [
        ...names.map((name) => ({
          cdkdName: name,
          template: name === recordName ? parentTemplate : { Resources: {} },
          state: RECORDS[name]!,
        })),
        {
          cdkdName: childName,
          template: { Resources: {} },
          state: stateOf(childName, {
            parentStack: recordName,
            parentLogicalId: 'Next',
            parentRegion: REGION,
          }),
        },
      ],
      tree,
      resolver: new IntrinsicFunctionResolver(REGION),
    });
    const value = (key: string): unknown =>
      paramsByCdkdName.get(childName)?.find((p) => p.ParameterKey === key)?.ParameterValue;
    return { name: value('N'), sub: value('S'), id: value('I') };
  },

  'cdkd import (resolveImportedProperties)': async (recordName) => {
    const template = {
      Resources: {
        Res: { Type: 'AWS::SQS::Queue', Properties: { N: NAME, S: SUB, I: ID } },
      },
    } as unknown as CloudFormationTemplate;
    const state = structuredClone(RECORDS[recordName]!);
    state.resources = {
      Res: {
        physicalId: 'res',
        resourceType: 'AWS::SQS::Queue',
        properties: { N: NAME, S: SUB, I: ID },
      },
    };
    await resolveImportedProperties(state, template, REGION, backend, getLogger());
    const props = state.resources['Res']!.properties as Record<string, unknown>;
    return { name: props['N'], sub: props['S'], id: props['I'] };
  },

  'destroy-time NoEcho re-resolution': async (recordName) => {
    const template = {
      Parameters: { Pw: { Type: 'String', NoEcho: true } },
      Resources: {
        Cr: {
          Type: 'Custom::Thing',
          Properties: {
            ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f',
            N: { 'Fn::Join': ['|', [{ Ref: 'Pw' }, NAME]] },
            S: { 'Fn::Join': ['|', [{ Ref: 'Pw' }, SUB]] },
            I: { 'Fn::Join': ['|', [{ Ref: 'Pw' }, ID]] },
          },
        },
      },
    } as unknown as CloudFormationTemplate;
    const reresolver = new TemplateNoEchoReresolver({
      template,
      stackName: recordName,
      resolvedStackName: () => expectedName(recordName),
      region: REGION,
      parameters: { Pw: 'pw' },
    });
    const values = await reresolver.valuesFor('Cr', {
      physicalId: 'cr',
      resourceType: 'Custom::Thing',
      properties: {
        ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f',
        N: '***',
        S: '***',
        I: '***',
      },
      noEchoLeaves: [['N'], ['S'], ['I']],
    } as never);
    const leaf = (key: string): unknown =>
      String(values?.leaves.find((l) => l.coordinate[0] === key)?.value).split('|')[1];
    // It holds no stack record, so it withholds an AWS::StackId coordinate rather than derive one
    // (#9363).
    expect(values?.leaves.some((l) => l.coordinate[0] === 'I')).toBe(false);
    return { name: leaf('N'), sub: leaf('S') };
  },

  'cdkd import outputs pass (recordImportedOutputs)': async (recordName) => {
    const template = {
      Resources: {},
      Outputs: { N: { Value: NAME }, S: { Value: SUB }, I: { Value: ID } },
    } as unknown as CloudFormationTemplate;
    const state = structuredClone(RECORDS[recordName]!);
    await recordImportedOutputs(
      {
        stateBackend: backend,
        lockManager: {} as never,
        providerRegistry: { getProviderFor: vi.fn() } as never,
        exportIndexStore: undefined,
        logger: { warn: vi.fn(), debug: vi.fn() },
      } as never,
      recordName,
      REGION,
      template,
      state,
      null
    );
    return { name: state.outputs['N'], sub: state.outputs['S'], id: state.outputs['I'] };
  },

  'cdkd diff template Rules (bindParametersAndConditions)': async (recordName) => {
    const state = structuredClone(RECORDS[recordName]!);
    const assert = (description: string, node: unknown, value: string) => ({
      Assertions: [{ Assert: { 'Fn::Equals': [node, value] }, AssertDescription: description }],
    });
    const template = {
      Resources: {},
      Rules: {
        RName: assert('name-differs', NAME, expectedName(recordName)),
        RSub: assert('sub-differs', SUB, `/${expectedName(recordName)}/p`),
        RId: assert('id-differs', ID, expectedId(recordName)),
        RControl: assert('control-refused', ID, 'never'),
      },
    } as unknown as CloudFormationTemplate;
    const { refusals } = await bindParametersAndConditions({
      template,
      parameters: undefined,
      stackName: recordName,
      resolvedStackName: stackNameResolverFor(recordName, state, stateRecordReader(backend, REGION)),
      stateBackend: backend,
      currentState: state,
      intrinsicResolver: new IntrinsicFunctionResolver(REGION),
      inheritedForResolver: undefined,
      inheritedSecrets: undefined,
      hiddenParameters: undefined,
      parentUnresolvedParameters: undefined,
      parentRow: undefined,
      attributeHealer: undefined,
      deployBinds: true,
      mayWriteSsm: undefined,
    });
    const text = refusals.join('\n');
    // The control proves the rules ran: an unevaluated rule refuses nothing.
    expect(text).toContain('control-refused');
    const verdict = (description: string, value: string): string =>
      text.includes(description) ? `REFUSED ${description}` : value;
    return {
      name: verdict('name-differs', expectedName(recordName)),
      sub: verdict('sub-differs', `/${expectedName(recordName)}/p`),
      id: verdict('id-differs', expectedId(recordName)),
    };
  },

  'cdkd diff conditions (bindParametersAndConditions)': async (recordName) => {
    const state = structuredClone(RECORDS[recordName]!);
    const equals = (node: unknown, value: string) => ({ 'Fn::Equals': [node, value] });
    const template = {
      Resources: {},
      Conditions: {
        CName: equals(NAME, expectedName(recordName)),
        CSub: equals(SUB, `/${expectedName(recordName)}/p`),
        CId: equals(ID, expectedId(recordName)),
      },
    } as unknown as CloudFormationTemplate;
    const { conditions } = await bindParametersAndConditions({
      template,
      parameters: undefined,
      stackName: recordName,
      resolvedStackName: stackNameResolverFor(recordName, state, stateRecordReader(backend, REGION)),
      stateBackend: backend,
      currentState: state,
      intrinsicResolver: new IntrinsicFunctionResolver(REGION),
      inheritedForResolver: undefined,
      inheritedSecrets: undefined,
      hiddenParameters: undefined,
      parentUnresolvedParameters: undefined,
      parentRow: undefined,
      attributeHealer: undefined,
      deployBinds: false,
      mayWriteSsm: undefined,
    });
    const verdict = (name: string, value: string): string =>
      conditions?.[name] === true ? value : `FALSE ${name}`;
    return {
      name: verdict('CName', expectedName(recordName)),
      sub: verdict('CSub', `/${expectedName(recordName)}/p`),
      id: verdict('CId', expectedId(recordName)),
    };
  },

  'cdkd scrub (scrubStack)': async (recordName) => {
    // The stored leaf embeds a secret beside each value: scrub writes its reference back in place
    // only where it renders the template's value exactly.
    const join = (node: unknown) => ({ 'Fn::Join': ['|', [SCRUB_REF, node]] });
    const template = {
      Resources: {
        P: {
          Type: 'AWS::SSM::Parameter',
          Properties: { Type: 'String', N: join(NAME), S: join(SUB), I: join(ID) },
        },
      },
      Outputs: {},
    } as unknown as CloudFormationTemplate;
    const state = structuredClone(RECORDS[recordName]!);
    state.resources = {
      P: {
        physicalId: 'p',
        resourceType: 'AWS::SSM::Parameter',
        properties: {
          Type: 'String',
          N: `${SCRUB_SECRET}|${expectedName(recordName)}`,
          S: `${SCRUB_SECRET}|/${expectedName(recordName)}/p`,
          I: `${SCRUB_SECRET}|${expectedId(recordName)}`,
        },
        attributes: {},
        dependencies: [],
      },
    };
    const saveState = vi.fn(async () => 'etag-2');
    await scrubStack(
      { stackName: recordName, template } as never,
      REGION,
      {
        getState: vi.fn(async (name: string) =>
          name === recordName
            ? { state: structuredClone(state), etag: 'etag-1' }
            : Object.hasOwn(RECORDS, name)
              ? { state: structuredClone(RECORDS[name]) }
              : null
        ),
        saveState,
        purgeNoncurrentVersions: vi.fn(async () => undefined),
        listStacks: vi.fn(async () => []),
      } as never,
      {
        acquireLockWithRetry: vi.fn(async () => undefined),
        listRetiringExports: vi.fn(async () => undefined),
        releaseLock: vi.fn(async () => undefined),
      } as never,
      { dryRun: false, logger: getLogger() } as never
    );
    const saved = (saveState.mock.calls.at(-1) as unknown[] | undefined)?.[2] as
      | StackState
      | undefined;
    const props = (saved?.resources['P']?.properties ?? {}) as Record<string, unknown>;
    expect(JSON.stringify(saved ?? {})).not.toContain(SCRUB_SECRET);
    const value = (key: string): unknown => {
      const text = String(props[key]);
      return text.startsWith(`${SCRUB_REF}|`) ? text.slice(SCRUB_REF.length + 1) : text;
    };
    return { name: value('N'), sub: value('S'), id: value('I') };
  },

  'cdkd local --from-state (S3LocalStateProvider)': async (recordName) => {
    localRecords.current = RECORDS;
    await new S3LocalStateProvider({ statePrefix: 'cdkd' })
      .load(recordName, REGION)
      .catch(() => undefined);
    return { name: deployedNestedStackNameOf(recordName) };
  },

  'cdkd export default CloudFormation stack name': async (recordName) => {
    return { name: cdkd2cfnStackName(recordName, recordOf) };
  },
};

describe('a nested child resolves AWS::StackName / AWS::StackId to the one helper value (#9320)', () => {
  it('the helper value is CloudFormation-shaped and the grandchild nests under the child', () => {
    expect(expectedName('Root~Kid')).toMatch(/^Root-Kid-[A-Z0-9]{12}$/);
    expect(expectedName('Root~Kid~Grand')).toMatch(
      new RegExp(`^${expectedName('Root~Kid')}-Grand-[A-Z0-9]{12}$`)
    );
  });

  it('a migrated child keeps its CloudFormation name, and a later child nests under it (#9357)', () => {
    expect(resolvedStackNameFrom('Root~Mig', recordOf)).toBe('Root-Mig-1A2B3C4D5E6F7');
    expect(resolvedStackNameFrom('Root~Mig~Leaf', recordOf)).toBe(
      'Root-Mig-1A2B3C4D5E6F7-Leaf-QWERTY123456'
    );
    expect(resolvedStackNameFrom('Root~Mig~New', recordOf)).toMatch(/^Root-Mig-1A2B3C4D5E6F7-New-[A-Z0-9]{12}$/);
  });

  it("a run's identity keeps a migrated name beside a first-deploy instance id (#9357)", () => {
    const identity = engineRunIdentity(
      { migratedStackName: MIGRATED_NAMES['Root~Mig'], migratedStackId: MIGRATED_IDS['Root~Mig'] },
      { stackInstanceId: 'eeeeeeee-ffff-4000-8111-222222222222', stackIdFromInstance: true }
    );
    expect(identity).toEqual({
      stackInstanceId: 'eeeeeeee-ffff-4000-8111-222222222222',
      stackIdFromInstance: true,
      migratedStackName: MIGRATED_NAMES['Root~Mig'],
      migratedStackId: MIGRATED_IDS['Root~Mig'],
    });
    expect(stackIdTailOf(identity, 'Root~Mig')).toBe(MIGRATED_IDS['Root~Mig']);
    expect(engineResolvedStackName(
      { parentStack: 'Root', parentLogicalId: 'Mig', parentRegion: REGION },
      identity,
      'Root~Mig'
    )).toBe(MIGRATED_NAMES['Root~Mig']);
  });

  it('the engine chain wiring (child-deploy, delete) yields the helper value', () => {
    for (const recordName of NESTED) expect(engineChainName(recordName)).toBe(expectedName(recordName));
    const ctx = { parentStackName: 'Root~Kid', parentResolvedStackName: () => expectedName('Root~Kid') };
    expect(resolvedParentStackNameOf(ctx as never)).toBe(expectedName('Root~Kid'));
    expect(resolvedParentStackNameOf({ parentStackName: 'Root~Kid' } as never)).toBeUndefined();
    expect(resolvedParentStackNameOf({ parentStackName: 'Root' } as never)).toBe('Root');
  });

  for (const [entryPoint, resolve] of Object.entries(ENTRY_POINTS)) {
    // cdkd local serves a nested child's name only; a root's is its record name.
    for (const recordName of entryPoint.startsWith('cdkd local') ? NESTED : ROWS) {
      it(`${entryPoint}: ${recordName}`, async () => {
        resetAccountInfoCache();
        const got = await resolve(recordName);
        const expected = {
          name: expectedName(recordName),
          sub: `/${expectedName(recordName)}/p`,
          id: expectedId(recordName),
        };
        expect(Object.keys(got).length).toBeGreaterThan(0);
        expect(got).toEqual(
          Object.fromEntries(Object.keys(got).map((key) => [key, expected[key as keyof Resolved]]))
        );
        expect(JSON.stringify(got)).not.toContain('~');
      });
    }
  }

  it("cdkd diff leaves a never-deployed child's name unknown: its first deploy mints the suffix", async () => {
    resetAccountInfoCache();
    const row = {
      Type: 'AWS::CloudFormation::Stack',
      Properties: { Parameters: { N: NAME, S: SUB, I: ID } },
    };
    const unresolved = new Set<string>();
    const params = await resolveChildStackParameters(
      row as never,
      { Resources: { Next: row } } as unknown as CloudFormationTemplate,
      stateOf('Root~Fresh', {}),
      REGION,
      'Root~Fresh',
      backend,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      unresolved
    );
    expect(params).toEqual({});
    expect([...unresolved].sort()).toEqual(['I', 'N', 'S']);
  });

  it("cdkd diff renders no legacy suffix for a never-deployed child's output", async () => {
    resetAccountInfoCache();
    const template = {
      Resources: {},
      Outputs: { N: { Value: NAME } },
    } as unknown as CloudFormationTemplate;
    const result = await computeStackDiff(
      stateOf('Root~Fresh', {}),
      template,
      REGION,
      'Root~Fresh',
      backend,
      new DiffCalculator()
    );
    const legacy = resolvedStackNameFrom('Root~Fresh', () => undefined);
    expect(JSON.stringify(result.outputChanges)).not.toContain(legacy);
    // Only the deploy knows it: the output is unknown, not dropped and not guessed.
    expect(await result.settledOutput('N')).toEqual({ kind: 'unknown' });
  });

  it('a recorded StackId override answers without reading an unknown nested name', async () => {
    resetAccountInfoCache();
    const override = 'arn:aws:cloudformation:us-east-1:123456789012:stack/Signal/1234';
    const context = {
      template: { Resources: {} },
      resources: {},
      stackName: 'Root~Kid',
      stackIdOverride: () => override,
    };
    expect(await new IntrinsicFunctionResolver(REGION).resolve(ID, context as never)).toBe(override);
  });

  it("a failure deriving the name is non-retryable: a retry cannot change a record's id", async () => {
    resetAccountInfoCache();
    const context = {
      template: { Resources: {} },
      resources: {},
      stackName: 'Root~Kid',
      resolvedStackName: () => Promise.reject(new Error('derivation failed')),
    };
    const error = await new IntrinsicFunctionResolver(REGION)
      .resolve(NAME, context as never)
      .then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it('a malformed migratedStackId refuses non-retryably, Fn::Select out of bounds too (#9363)', async () => {
    const context = {
      template: { Resources: {} },
      resources: {},
      stackName: 'Root',
      stackIdTail: () => stackIdTailOf({ migratedStackId: 'not-a-stack-id' }, 'Root'),
    };
    const select = { 'Fn::Select': [9, { 'Fn::Split': ['/', ID] }] };
    // A signal receiver's override answers the StackId, so only the out-of-bounds arm reads the tail.
    const overridden = {
      ...context,
      stackIdOverride: () => 'arn:aws:cloudformation:us-east-1:123456789012:stack/Signal/1234',
    };
    for (const [node, ctx] of [
      [ID, context],
      [select, overridden],
    ] as const) {
      resetAccountInfoCache();
      const error = await new IntrinsicFunctionResolver(REGION)
        .resolve(node, ctx as never)
        .then(() => undefined, (e: unknown) => e);
      expect(String((error as Error | undefined)?.message)).toMatch(/holds a migratedStackId/);
      expect(isMarkedNonRetryable(error)).toBe(true);
    }
  });

  it('ancestors are read read-only, so a newer schema never refuses a name read', async () => {
    const calls: unknown[][] = [];
    const spy = {
      getState: async (...args: unknown[]) => {
        calls.push(args);
        return { state: structuredClone(RECORDS[args[0] as string]!) };
      },
    };
    const name = await resolvedStackNameOf(
      'Root~Kid~Grand',
      RECORDS['Root~Kid~Grand'],
      stateRecordReader(spy as never, REGION)
    );
    expect(name).toBe(expectedName('Root~Kid~Grand'));
    expect(calls).toEqual([['Root~Kid', REGION, { readOnly: true }]]);
  });

  it('a context naming a nested record without the helper refuses instead of serving it', async () => {
    resetAccountInfoCache();
    const resolver = new IntrinsicFunctionResolver(REGION);
    const context = { template: { Resources: {} }, resources: {}, stackName: 'Root~Kid' };
    for (const node of [NAME, SUB, ID]) {
      await expect(resolver.resolve(node, context as never)).rejects.toThrow(
        UnresolvedNestedStackNameError
      );
    }
    const root = { template: { Resources: {} }, resources: {}, stackName: 'Root' };
    expect(await resolver.resolve(NAME, root as never)).toBe('Root');
  });
});
