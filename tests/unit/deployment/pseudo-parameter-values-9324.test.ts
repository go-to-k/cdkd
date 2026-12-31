/**
 * Every CloudFormation pseudo parameter, in every context a stack is deployed in, gets the value
 * CloudFormation would give it, never a cdkd-internal name (#9324). The cases are generated from
 * `PSEUDO_PARAMETER_NAMES` x `CONTEXTS`, through every consumer that gives a value: the deploy and
 * diff resolver, `cdkd state refresh-observed --accept-refused`, `cdkd diff`'s export taint and the
 * `cdkd local` bags.
 *
 * The last block is the ratchet: a src file that gives a pseudo parameter a value on its own,
 * outside the entry point and the sites listed below, fails it.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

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

const ACCOUNT = '123456789012';
const stsSend = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: vi.fn(() => ({ sts: { send: stsSend } })),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const waitMock = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-cloudformation')>()),
  waitUntilChangeSetCreateComplete: waitMock,
}));

import {
  PSEUDO_PARAMETER_NAMES,
  type PseudoParameterName,
  pseudoParameterBag,
  pseudoParameterValue,
  resolvePseudoParameterValue,
  substitutePseudoParameters,
} from '../../../src/deployment/intrinsic-resolver/pseudo-parameter-values.js';
import {
  IntrinsicFunctionResolver,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import type { ResolverContext } from '../../../src/deployment/intrinsic-resolver/context.js';
import { stackIdTailFromInstanceId, stackIdTailOf } from '../../../src/state/stack-id-tail.js';
import {
  resolvedChildStackName,
  resolvedStackNameFrom,
  stackNameResolverFor,
} from '../../../src/state/nested-stack-name.js';
import {
  pseudoStackName,
  resolvePseudoParameter,
} from '../../../src/deployment/intrinsic-resolver/functions/pseudo-parameter.js';
import { stackIdArn } from '../../../src/deployment/intrinsic-resolver/stack-id-arn.js';
import {
  effectiveAccountInfoRegion,
  getAccountInfo,
} from '../../../src/deployment/intrinsic-resolver/support.js';
import { judgeAcceptRefused } from '../../../src/cli/commands/state-refresh-observed.js';
import { markAppProducerTaint } from '../../../src/cli/commands/diff-recursive/cross-stack-taint.js';
import { CrossStackPreview } from '../../../src/analyzer/cross-stack-preview.js';
import { derivePseudoParametersFromRegion } from '../../../src/local/intrinsic-image.js';
import { derivePseudoParametersFromRegion as upstreamPseudoParameters } from 'cdk-local/internal';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { engineResolvedStackName } from '../../../src/deployment/deploy-engine/resolved-stack-name.js';
import { recordInheritedPseudoParameterValues } from '../../../src/deployment/intrinsic-resolver/parameter-secrets.js';
import { pseudoBindingOf } from '../../../src/deployment/secret-redaction/nested-stack/pseudo-parameters.js';
import { AWS_NO_VALUE } from '../../../src/deployment/intrinsic-resolver/ref-values.js';
import { expandMacros } from '../../../src/synthesis/macro-expander.js';
import { resolvePseudoParameterIntrinsics } from '../../../src/cli/commands/import.js';
import { canonicalizeRegion, derivePartitionAndUrlSuffix } from '../../../src/utils/aws-partition.js';

const INSTANCE_ID = '7d0c9a52-1f7e-4a8e-9a43-0c2a4c1a9e11';
/** The tail every stack deployed with INSTANCE_ID already carries in its AWS::StackId. */
const DERIVED_TAIL = 'a4365b25-aa80-41da-8bb7-bdd01d9339a5';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const REGIONS = ['us-east-1', 'eu-west-1', 'cn-north-1', 'us-gov-west-1', 'EU-WEST-1'] as const;

beforeEach(() => {
  resetAccountInfoCache();
  stsSend.mockReset();
  stsSend.mockResolvedValue({ Account: ACCOUNT });
  waitMock.mockReset();
  waitMock.mockResolvedValue({});
});

type Transform = (
  template: Record<string, unknown>,
  transient: { name: string; id: string; region: string; account: string }
) => Record<string, unknown>;

/** What a transform's Processed template holds for each pseudo parameter it resolves. */
function literalFor(
  name: string,
  transient: { name: string; id: string; region: string; account: string }
): unknown {
  const { partition, urlSuffix } = derivePartitionAndUrlSuffix(transient.region);
  const values: Record<string, unknown> = {
    'AWS::StackName': transient.name,
    'AWS::StackId': transient.id,
    'AWS::Region': transient.region,
    'AWS::AccountId': transient.account,
    'AWS::Partition': partition,
    'AWS::URLSuffix': urlSuffix,
    'AWS::NotificationARNs': [],
  };
  return values[name];
}

function rewriteRefs(node: unknown, replace: (ref: string) => unknown): unknown {
  if (Array.isArray(node)) return node.map((n) => rewriteRefs(n, replace));
  if (node === null || typeof node !== 'object') return node;
  const record = node as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 1 && keys[0] === 'Ref' && typeof record['Ref'] === 'string') {
    return replace(record['Ref']);
  }
  if (keys.length === 1 && keys[0] === 'Fn::Sub' && typeof record['Fn::Sub'] === 'string') {
    const text = (record['Fn::Sub'] as string).replace(/\$\{([^}]+)\}/g, (whole, ref: string) => {
      const value = replace(ref);
      return typeof value === 'string' ? value : whole;
    });
    return { 'Fn::Sub': text };
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    const value = rewriteRefs(v, replace);
    if (value !== DROP) out[k] = value;
  }
  return out;
}
const DROP = Symbol('drop');

/** AWS::LanguageExtensions resolves every pseudo parameter it can into a literal. */
const languageExtensions: Transform = (template, transient) =>
  rewriteRefs(template, (ref) =>
    ref === 'AWS::NoValue' ? DROP : (literalFor(ref, transient) ?? { Ref: ref })
  ) as Record<string, unknown>;
/** AWS::Serverless keeps intrinsics as written. */
const serverless: Transform = (template) => template;
/** A custom macro sees the region and account in its event, never the stack's name or ID. */
const customMacro: Transform = (template, transient) =>
  rewriteRefs(template, (ref) =>
    ref === 'AWS::Region' || ref === 'AWS::AccountId'
      ? literalFor(ref, transient)
      : { Ref: ref }
  ) as Record<string, unknown>;

interface Context {
  readonly label: string;
  /** The stack name the resolver is handed today: a nested child's is its state record name. */
  readonly recordName: string;
  readonly nestedDepth: 0 | 1 | 2;
  readonly transform?: { readonly id: string; readonly apply: Transform };
}

const CONTEXTS: readonly Context[] = [
  { label: 'root', recordName: 'MyStack', nestedDepth: 0 },
  { label: 'nested depth 1', recordName: 'MyStack~Child', nestedDepth: 1 },
  { label: 'nested depth 2', recordName: 'MyStack~Child~Leaf', nestedDepth: 2 },
  {
    label: 'nested child a macro expands',
    recordName: 'MyStack~Child',
    nestedDepth: 1,
    transform: { id: 'AWS::LanguageExtensions', apply: languageExtensions },
  },
  {
    label: 'root expanded by AWS::LanguageExtensions',
    recordName: 'MyStack',
    nestedDepth: 0,
    transform: { id: 'AWS::LanguageExtensions', apply: languageExtensions },
  },
  {
    label: 'root expanded by AWS::Serverless',
    recordName: 'MyStack',
    nestedDepth: 0,
    transform: { id: 'AWS::Serverless-2016-10-31', apply: serverless },
  },
  {
    label: 'root expanded by a custom macro',
    recordName: 'MyStack',
    nestedDepth: 0,
    transform: { id: 'MyCustomMacro', apply: customMacro },
  },
];

const STACK_IDENTITY: ReadonlySet<PseudoParameterName> = new Set(['AWS::StackName', 'AWS::StackId']);

/** The state records a deploy reads a stack's identity from; each holds its own instance id. */
const RECORDS: Readonly<Record<string, { stackInstanceId: string; stackIdFromInstance: true }>> = {
  MyStack: { stackInstanceId: INSTANCE_ID, stackIdFromInstance: true },
  'MyStack~Child': { stackInstanceId: '0b6f3a7e-2c1d-4e5f-8a9b-1c2d3e4f5a6b', stackIdFromInstance: true },
  'MyStack~Child~Leaf': {
    stackInstanceId: '9e8d7c6b-5a4f-4e3d-9c2b-1a0f9e8d7c6b',
    stackIdFromInstance: true,
  },
};
const recordOf = (recordName: string) => RECORDS[recordName];

/** CloudFormation's name for the context's stack, built from #9320's derivation by hand. */
function expectedStackName(context: Context): string {
  if (context.nestedDepth === 0) return 'MyStack';
  const child = resolvedChildStackName('MyStack', 'Child', RECORDS['MyStack~Child'], 'MyStack~Child');
  if (context.nestedDepth === 1) return child;
  return resolvedChildStackName(child, 'Leaf', RECORDS['MyStack~Child~Leaf'], 'MyStack~Child~Leaf');
}

function expectedTail(context: Context): string {
  return stackIdTailFromInstanceId(RECORDS[context.recordName]!.stackInstanceId);
}

/** The resolver context a deploy hands the stack: the record name plus its resolved identity. */
function resolverContextFor(
  context: Context,
  template: Record<string, unknown>,
  readRecord: (recordName: string) => unknown = recordOf
): ResolverContext {
  const own = RECORDS[context.recordName];
  return {
    template: template as never,
    resources: {},
    stackName: context.recordName,
    stackIdTail: () => stackIdTailOf(own, context.recordName),
    ...(context.nestedDepth > 0 && {
      resolvedStackName: stackNameResolverFor(context.recordName, own, readRecord as never),
    }),
  };
}

function cfnClientFor(apply: Transform, region: string) {
  let processed: unknown;
  const send = vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
    switch (cmd.constructor.name) {
      case 'CreateChangeSetCommand': {
        const name = cmd.input['StackName'] as string;
        const id = `arn:aws:cloudformation:${region}:${ACCOUNT}:stack/${name}/34182080-0065-11f2-a9f7-0ee6188a468b`;
        const body = JSON.parse(cmd.input['TemplateBody'] as string) as Record<string, unknown>;
        delete body['Transform'];
        processed = apply(body, { name, id, region, account: ACCOUNT });
        return { Id: 'cs', StackId: id };
      }
      case 'GetTemplateCommand':
        return { TemplateBody: JSON.stringify(processed) };
      default:
        return {};
    }
  });
  return { send, destroy: vi.fn() };
}

function templateReading(name: PseudoParameterName): Record<string, unknown> {
  const subbable = name !== 'AWS::NotificationARNs' && name !== 'AWS::NoValue';
  return {
    Resources: {
      R: {
        Type: 'AWS::SSM::Parameter',
        Properties: {
          V: { Ref: name },
          ...(subbable && { S: { 'Fn::Sub': `x-\${${name}}-y` } }),
        },
      },
    },
  };
}

/** The properties of R after the context's expansion and the deploy's resolution. */
async function deployedProperties(
  name: PseudoParameterName,
  context: Context,
  region: string,
  readRecord?: (recordName: string) => unknown
): Promise<Record<string, unknown>> {
  let template = templateReading(name);
  if (context.transform !== undefined) {
    // The CLI folds --region and AWS_REGION before the expansion runs.
    const expansionRegion = canonicalizeRegion(region);
    template = (await expandMacros(
      { Transform: context.transform.id, ...template },
      {
        region: expansionRegion,
        cfnClient: cfnClientFor(context.transform.apply, expansionRegion) as never,
        ...(context.nestedDepth > 0 && { nested: new Set<string>() }),
      }
    )) as unknown as Record<string, unknown>;
  }
  const resolverContext = resolverContextFor(context, template, readRecord);
  const resources = template['Resources'] as Record<string, { Properties: unknown }>;
  return (await new IntrinsicFunctionResolver(region).resolve(
    resources['R']!.Properties,
    resolverContext
  )) as Record<string, unknown>;
}

/** CloudFormation's shape for each parameter, given the region the stack deploys in. */
function expectCfnShape(
  name: PseudoParameterName,
  value: unknown,
  region: string,
  stackName: string,
  tail: string
): void {
  const canonical = canonicalizeRegion(region);
  const { partition, urlSuffix } = derivePartitionAndUrlSuffix(canonical);
  const text = JSON.stringify(value) ?? '';
  expect(text).not.toContain('~');
  expect(text).not.toContain('cdkd-macro-expand');
  switch (name) {
    case 'AWS::Region':
      expect(value).toBe(canonical);
      break;
    case 'AWS::AccountId':
      expect(value).toBe(ACCOUNT);
      break;
    case 'AWS::Partition':
      expect(value).toBe(partition);
      break;
    case 'AWS::URLSuffix':
      expect(value).toBe(urlSuffix);
      break;
    case 'AWS::StackName':
      expect(value).toMatch(/^[A-Za-z][A-Za-z0-9-]{0,127}$/);
      expect(value).toBe(stackName);
      break;
    case 'AWS::StackId':
      expect(value).toMatch(
        new RegExp(
          `^arn:${partition}:cloudformation:${canonical}:\\d{12}:stack/[A-Za-z][A-Za-z0-9-]*/${UUID.source}$`
        )
      );
      expect(value).toBe(
        `arn:${partition}:cloudformation:${canonical}:${ACCOUNT}:stack/${stackName}/${tail}`
      );
      break;
    case 'AWS::NotificationARNs':
      expect(value).toEqual([]);
      break;
    case 'AWS::NoValue':
      break;
  }
}

describe('every pseudo parameter in every context gets the value CloudFormation gives it', () => {
  for (const context of CONTEXTS) {
    describe(context.label, () => {
      for (const name of PSEUDO_PARAMETER_NAMES) {
        it(`${name}`, async () => {
          for (const region of REGIONS) {
            resetAccountInfoCache();
            stsSend.mockClear();
            const reads: string[] = [];
            const props = await deployedProperties(name, context, region, (recordName) => {
              reads.push(recordName);
              return recordOf(recordName);
            });
            // Laziness: no STS call and no ancestor read for a value that does not need one.
            if (name !== 'AWS::AccountId' && name !== 'AWS::StackId') {
              expect(stsSend).not.toHaveBeenCalled();
            }
            if (!STACK_IDENTITY.has(name)) expect(reads).toEqual([]);
            if (name === 'AWS::NoValue') {
              expect(Object.hasOwn(props, 'V')).toBe(false);
              continue;
            }
            expectCfnShape(name, props['V'], region, expectedStackName(context), expectedTail(context));
            if (name !== 'AWS::NotificationARNs') expect(props['S']).toBe(`x-${props['V'] as string}-y`);
          }
        });
      }
    });
  }
});

describe('the entry point', () => {
  it('names exactly the eight pseudo parameters', () => {
    expect([...PSEUDO_PARAMETER_NAMES].sort()).toEqual(
      [
        'AWS::AccountId',
        'AWS::NoValue',
        'AWS::NotificationARNs',
        'AWS::Partition',
        'AWS::Region',
        'AWS::StackId',
        'AWS::StackName',
        'AWS::URLSuffix',
      ].sort()
    );
  });

  it('leaves a parameter unanswered when its input is not given', () => {
    for (const name of PSEUDO_PARAMETER_NAMES) {
      const value = pseudoParameterValue(name, {});
      if (name === 'AWS::NotificationARNs') expect(value).toEqual([]);
      else if (name === 'AWS::NoValue') expect(value).toBe(AWS_NO_VALUE);
      else expect(value).toBeUndefined();
    }
    expect(pseudoParameterValue('AWS::Unknown', { region: 'us-east-1' })).toBeUndefined();
  });

  it('gives a fresh NotificationARNs list per call', () => {
    const a = pseudoParameterValue('AWS::NotificationARNs', {});
    const b = pseudoParameterValue('AWS::NotificationARNs', {});
    expect(a).not.toBe(b);
  });

  it('asks for the account and stack id only when the parameter reads it', async () => {
    const accountId = vi.fn(async () => ACCOUNT);
    const stackId = vi.fn(async () => 'arn:aws:cloudformation:us-east-1:1:stack/S/x');
    const values: Record<string, unknown> = {};
    for (const name of PSEUDO_PARAMETER_NAMES) {
      values[name] = await resolvePseudoParameterValue(name, {
        region: 'us-east-1',
        stackName: 'S',
        accountId,
        stackId,
      });
    }
    expect(values).toEqual({
      'AWS::AccountId': ACCOUNT,
      'AWS::NotificationARNs': [],
      'AWS::NoValue': AWS_NO_VALUE,
      'AWS::Partition': 'aws',
      'AWS::Region': 'us-east-1',
      'AWS::StackId': 'arn:aws:cloudformation:us-east-1:1:stack/S/x',
      'AWS::StackName': 'S',
      'AWS::URLSuffix': 'amazonaws.com',
    });
    expect(accountId).toHaveBeenCalledTimes(1);
    expect(stackId).toHaveBeenCalledTimes(1);
  });

  // Already-deployed root stacks: the resolver's values are what their resources were named from.
  it("agrees byte for byte with the deploy resolver's value for a root stack", async () => {
    for (const region of REGIONS) {
      for (const name of PSEUDO_PARAMETER_NAMES) {
        const resolver = new IntrinsicFunctionResolver(region);
        const context: ResolverContext = {
          template: { Resources: {} },
          resources: {},
          stackName: 'MyStack',
          stackIdTail: () => stackIdTailFromInstanceId(INSTANCE_ID),
        };
        const fromResolver = await resolver.resolve({ Ref: name }, context);
        const { partition } = derivePartitionAndUrlSuffix(region);
        const entry = pseudoParameterValue(name, {
          region,
          accountId: ACCOUNT,
          stackName: 'MyStack',
          stackId: `arn:${partition}:cloudformation:${canonicalizeRegion(region)}:${ACCOUNT}:stack/MyStack/${DERIVED_TAIL}`,
        });
        if (name === 'AWS::NoValue') expect(entry).toBe(AWS_NO_VALUE);
        else expect(entry).toEqual(fromResolver);
      }
    }
  });

  it('keeps the StackId of a deployed root stack, legacy tail and derived tail alike', async () => {
    const legacy = await new IntrinsicFunctionResolver('us-east-1').resolve(
      { Ref: 'AWS::StackId' },
      { template: { Resources: {} }, resources: {}, stackName: 'MyStack' }
    );
    expect(legacy).toBe(`arn:aws:cloudformation:us-east-1:${ACCOUNT}:stack/MyStack/cdkd`);
    expect(stackIdTailFromInstanceId(INSTANCE_ID)).toBe(DERIVED_TAIL);
  });

  it("keeps cdkd import's pre-pass values byte for byte (Region, Partition, URLSuffix, AccountId)", async () => {
    for (const region of REGIONS) {
      const canonical = canonicalizeRegion(region);
      const before = derivePartitionAndUrlSuffix(canonical);
      const resolved = await resolvePseudoParameterIntrinsics(
        {
          R: { Ref: 'AWS::Region' },
          P: { Ref: 'AWS::Partition' },
          U: { 'Fn::Sub': '${AWS::URLSuffix}' },
          A: { 'Fn::Join': ['-', [{ Ref: 'AWS::AccountId' }, 'x']] },
          N: { Ref: 'AWS::StackName' },
        },
        region
      );
      expect(resolved).toEqual({
        R: canonical,
        P: before.partition,
        U: before.urlSuffix,
        A: `${ACCOUNT}-x`,
        N: { Ref: 'AWS::StackName' },
      });
    }
  });
});

/** The deploy resolver before it moved onto the entry point, transcribed. */
async function legacyResolvePseudoParameter(
  resolver: IntrinsicFunctionResolver,
  name: string,
  context: ResolverContext
): Promise<unknown> {
  switch (name) {
    case 'AWS::Region':
      return effectiveAccountInfoRegion(resolver.resolverRegion);
    case 'AWS::AccountId':
      return (await getAccountInfo(resolver.resolverRegion)).accountId;
    case 'AWS::Partition':
      return derivePartitionAndUrlSuffix(effectiveAccountInfoRegion(resolver.resolverRegion)).partition;
    case 'AWS::StackName':
      return (await pseudoStackName(context)) ?? 'UnknownStack';
    case 'AWS::StackId':
      return stackIdArn(resolver, {
        resolveStackName: () => pseudoStackName(context),
        stackIdTail: context.stackIdTail,
        stackIdOverride: context.stackIdOverride,
      });
    case 'AWS::URLSuffix':
      return derivePartitionAndUrlSuffix(resolver.resolverRegion).urlSuffix;
    case 'AWS::NotificationARNs':
      return [];
    case 'AWS::NoValue':
      return AWS_NO_VALUE;
    default:
      return undefined;
  }
}

describe('already-deployed stacks keep their values byte for byte', () => {
  it('the deploy resolver gives what it gave before, in every context, region and stack id form', async () => {
    let compared = 0;
    for (const context of CONTEXTS) {
      for (const region of [...REGIONS, 'us-iso-east-1', 'eusc-de-east-1']) {
        for (const form of ['derived', 'legacy', 'override'] as const) {
          for (const name of [...PSEUDO_PARAMETER_NAMES, 'AWS::Unknown', 'MyBucket']) {
            const base = resolverContextFor(context, { Resources: {} });
            const ctx: ResolverContext = {
              ...base,
              ...(form === 'legacy' && { stackIdTail: () => undefined }),
              ...(form === 'override' && {
                stackIdOverride: () => `arn:aws:cloudformation:${region}:${ACCOUNT}:stack/Signal/x`,
              }),
            };
            const resolver = new IntrinsicFunctionResolver(region);
            const before = await legacyResolvePseudoParameter(resolver, name, ctx);
            if (before === undefined) {
              expect(await resolvePseudoParameter(resolver, name, ctx)).toBeUndefined();
              continue;
            }
            const after = await resolver.resolve({ Ref: name }, ctx);
            if (name === 'AWS::NoValue') expect(after).toBe(AWS_NO_VALUE);
            else expect(after).toEqual(before);
            compared++;
          }
        }
      }
    }
    expect(compared).toBe(CONTEXTS.length * 7 * 3 * PSEUDO_PARAMETER_NAMES.length);
  });

  it("a nested child's name has CloudFormation's <Parent>-<LogicalId>-<SUFFIX> shape", () => {
    expect(resolvedStackNameFrom('MyStack~Child', recordOf)).toMatch(/^MyStack-Child-[0-9A-Z]{12}$/);
    expect(resolvedStackNameFrom('MyStack~Child~Leaf', recordOf)).toMatch(
      /^MyStack-Child-[0-9A-Z]{12}-Leaf-[0-9A-Z]{12}$/
    );
    for (const context of CONTEXTS) {
      expect(expectedStackName(context)).toBe(resolvedStackNameFrom(context.recordName, recordOf));
    }
  });
});

describe("the deploy engine's own wiring of a nested child's identity", () => {
  const depth1 = { parentStack: 'MyStack', parentLogicalId: 'Child', parentRegion: 'us-east-1' };
  const depth2 = {
    parentStack: 'MyStack~Child',
    parentLogicalId: 'Leaf',
    parentRegion: 'us-east-1',
    parentResolvedStackName: () =>
      engineResolvedStackName(depth1, RECORDS['MyStack~Child'], 'MyStack~Child'),
  };

  it('resolves StackName and StackId to what the generated cases expect', async () => {
    for (const context of CONTEXTS.filter((c) => c.nestedDepth > 0)) {
      const parent = context.nestedDepth === 1 ? depth1 : depth2;
      const own = RECORDS[context.recordName];
      const ctx: ResolverContext = {
        template: { Resources: {} } as never,
        resources: {},
        stackName: context.recordName,
        stackIdTail: () => stackIdTailOf(own, context.recordName),
        resolvedStackName: () => engineResolvedStackName(parent, own, context.recordName),
      };
      for (const region of REGIONS) {
        const resolver = new IntrinsicFunctionResolver(region);
        const name = await resolver.resolve({ Ref: 'AWS::StackName' }, ctx);
        const id = await resolver.resolve({ Ref: 'AWS::StackId' }, ctx);
        expectCfnShape('AWS::StackName', name, region, expectedStackName(context), expectedTail(context));
        expectCfnShape('AWS::StackId', id, region, expectedStackName(context), expectedTail(context));
      }
    }
  });
});

describe('every other consumer gives the same value', () => {
  const refused = {
    physicalId: 'fn',
    resourceType: 'AWS::Lambda::Function',
    observedBaselineRefused: true as const,
    observedBaselineRefusalReason: 'unverifiable-parameter' as const,
  };
  const templateOf = (value: unknown) => ({
    Resources: { Fn: { Type: 'AWS::Lambda::Function', Properties: { Description: value } } },
  });

  it('cdkd state refresh-observed --accept-refused proves each value CloudFormation gives', () => {
    for (const context of CONTEXTS.filter((c) => c.transform === undefined)) {
      for (const stateRegion of REGIONS) {
        const region = canonicalizeRegion(stateRegion);
        const { partition, urlSuffix } = derivePartitionAndUrlSuffix(region);
        const stackName = expectedStackName(context);
        const expected: Partial<Record<PseudoParameterName, string>> = {
          'AWS::Region': region,
          'AWS::Partition': partition,
          'AWS::URLSuffix': urlSuffix,
          'AWS::AccountId': ACCOUNT,
          'AWS::StackName': stackName,
        };
        const judge = (name: string, recorded: string) =>
          judgeAcceptRefused({ ...refused, properties: { Description: recorded } }, 'Fn', templateOf({ Ref: name }), {
            stackName: context.recordName,
            ...(context.nestedDepth > 0 && { resolvedStackName: stackName }),
            region: stateRegion,
            resources: {},
          });
        for (const name of PSEUDO_PARAMETER_NAMES) {
          const value = expected[name];
          if (value === undefined) {
            // The record does not give it: unprovable, never a guess, whatever the record holds.
            for (const recorded of ['x', '', '[]', `arn:aws:cloudformation:${region}:${ACCOUNT}:stack/${stackName}/x`]) {
              const verdict = judge(name, recorded);
              expect(verdict.ok, `${name} ${recorded}`).toBe(false);
              expect(verdict.ok ? '' : verdict.reason).toMatch(/cannot work out from the state records/);
            }
            continue;
          }
          expect(judge(name, value), `${context.label} ${name}`).toEqual({ ok: true, legacy: false });
          expect(judge(name, `${value}x`).ok, name).toBe(false);
          if (name === 'AWS::StackName') expect(judge(name, context.recordName).ok).toBe(context.nestedDepth === 0);
          // A mis-cased state key: the deploy folded the region, so only the folded spelling is proven.
          if (name === 'AWS::Region' && stateRegion !== region) expect(judge(name, stateRegion).ok).toBe(false);
        }
      }
    }
  });

  it("cdkd diff's export taint names an export by the stack's own AWS::StackName", () => {
    const preview = new CrossStackPreview();
    preview.markTainted('Up', 'U', 'up-export', []);
    markAppProducerTaint(preview, [
      {
        stackName: 'Relay',
        template: {
          Resources: {},
          Outputs: {
            Named: { Value: { 'Fn::ImportValue': 'up-export' }, Export: { Name: { 'Fn::Sub': '${AWS::StackName}-again' } } },
          },
        } as unknown as CloudFormationTemplate,
      },
    ]);
    expect(preview.exportTainted('us-east-1', 'Relay-again')).toBe(true);
    expect(preview.exportTainted('us-east-1', 'Other-again')).toBe(false);
  });

  it("a nested child's secret re-read binds the parent's Region, Partition, URLSuffix and, when read, AccountId", async () => {
    const reread = {
      Resources: {
        R: { Properties: { V: { 'Fn::Select': [0, [{ 'Fn::Sub': '${AWS::AccountId}' }]] } } },
      },
    };
    for (const region of REGIONS) {
      for (const template of [{ Resources: {} }, reread]) {
        resetAccountInfoCache();
        stsSend.mockClear();
        const inherited = new Map([['secret-plaintext', '{{resolve:secretsmanager:s}}']]);
        await recordInheritedPseudoParameterValues(new IntrinsicFunctionResolver(region), inherited, template);
        const bound = pseudoBindingOf(inherited);
        const canonical = canonicalizeRegion(region);
        const { partition, urlSuffix } = derivePartitionAndUrlSuffix(canonical);
        expect(bound('AWS::Region')).toEqual({ value: canonical });
        expect(bound('AWS::Partition')).toEqual({ value: partition });
        expect(bound('AWS::URLSuffix')).toEqual({ value: urlSuffix });
        if (template === reread) {
          expect(bound('AWS::AccountId')).toEqual({ value: ACCOUNT });
        } else {
          expect(bound('AWS::AccountId')).toBeUndefined();
          expect(stsSend).not.toHaveBeenCalled();
        }
        for (const name of ['AWS::StackName', 'AWS::StackId', 'AWS::NotificationARNs', 'AWS::NoValue']) {
          expect(bound(name)).toBeUndefined();
        }
      }
    }
  });

  it('substitutes only placeholders the stack gives a string for', () => {
    const stack = { region: 'EU-WEST-1', stackName: 'S' };
    expect(substitutePseudoParameters('${AWS::StackName}-${AWS::Region}-${AWS::URLSuffix}', stack)).toBe(
      'S-eu-west-1-amazonaws.com'
    );
    for (const text of ['${AWS::AccountId}', '${AWS::StackId}', '${AWS::NotificationARNs}', '${AWS::NoValue}', '${!AWS::StackName}', '${Other}']) {
      expect(substitutePseudoParameters(text, stack)).toBe(text);
    }
    expect(substitutePseudoParameters('${AWS::StackName}', {})).toBe('${AWS::StackName}');
  });

  it("cdkd local's bags hold the entry point's values, and what cdk-local's own derivation gave", () => {
    for (const region of [...REGIONS, 'us-isob-east-1', 'eu-isoe-west-1', '']) {
      for (const accountId of [ACCOUNT, undefined]) {
        const bag = pseudoParameterBag({ region, accountId });
        const canonical = canonicalizeRegion(region);
        expect(bag).toEqual({
          ...(accountId !== undefined && { accountId }),
          region: canonical,
          ...(region !== '' && {
            partition: pseudoParameterValue('AWS::Partition', { region }),
            urlSuffix: pseudoParameterValue('AWS::URLSuffix', { region }),
          }),
        });
        expect(derivePseudoParametersFromRegion(region, accountId)).toEqual(
          upstreamPseudoParameters(canonical, accountId)
        );
      }
    }
    expect(pseudoParameterBag({})).toEqual({});
    expect(derivePseudoParametersFromRegion(undefined)).toBeUndefined();
  });
});

const SRC = join(__dirname, '../../../src');
const PSEUDO = '(?:StackName|StackId|Region|AccountId|Partition|URLSuffix|NotificationARNs|NoValue)';
/** Each is a shape that maps a pseudo parameter's name to a value. */
const VALUE_SHAPES: ReadonlyArray<{ shape: string; pattern: RegExp }> = [
  { shape: 'switch case', pattern: new RegExp(`case\\s+'AWS::${PSEUDO}'\\s*:`) },
  // A value after the name, not a list of names.
  { shape: 'map entry', pattern: new RegExp(`\\[[ \\t]*'AWS::${PSEUDO}'[ \\t]*,[ \\t]*[A-Za-z_$]`) },
  { shape: 'map set', pattern: new RegExp(`\\.set\\(\\s*'AWS::${PSEUDO}'`) },
  { shape: 'placeholder regex', pattern: new RegExp(`\\\\\\$\\\\\\{AWS::${PSEUDO}\\\\\\}`) },
  { shape: 'placeholder split', pattern: new RegExp(`split\\(\\s*'\\$\\{AWS::${PSEUDO}\\}'`) },
  { shape: 'restore target', pattern: new RegExp(`ref:\\s*'AWS::${PSEUDO}'`) },
  // NoValue is left out: each walk spells its removal in a sentinel of its own.
  {
    shape: 'equality return',
    pattern: new RegExp(
      `===\\s*'AWS::(?!NoValue')${PSEUDO}'\\s*\\)\\s*(?:\\{\\s*)?return\\s+(?!true\\b|false\\b|undefined\\b|;)`
    ),
  },
  { shape: 'object key', pattern: new RegExp(`(?<!case\\s{1,8})'AWS::${PSEUDO}'\\s*:`) },
  { shape: 'placeholder constant', pattern: new RegExp(`=\\s*'\\$\\{AWS::${PSEUDO}\\}'`) },
  // cdk-local's pseudo parameter bag, filled field by field or by cdk-local's own derivation.
  { shape: 'bag field', pattern: /\burlSuffix:\s*(?!string\b)[A-Za-z_$]/ },
  // Shorthand in an object literal, not a destructuring `const { urlSuffix } = ...`.
  { shape: 'partition spread', pattern: /\.\.\.\s*derivePartitionAndUrlSuffix\(/ },
  { shape: 'bag shorthand', pattern: /(?:(?<!\$)\{|,)\s*urlSuffix\s*[,}](?!\s*(?:=|of\b))/ },
  { shape: 'placeholder replace', pattern: new RegExp(`\\.replace(?:All)?\\(\\s*'\\$\\{AWS::${PSEUDO}\\}'`) },
  {
    shape: 'equality ternary',
    pattern: new RegExp(`===\\s*'AWS::(?!NoValue')${PSEUDO}'\\s*\\?(?!\\s*(?:true|false)\\b)`),
  },
  { shape: 'upstream bag', pattern: /derivePseudoParametersFromRegion\b[^;]*from\s+'cdk-local/ },
];

/** Sites allowed a value-giving shape. A held site moves onto the entry point and leaves the list. */
const ALLOWED: Readonly<Record<string, string>> = {
  'deployment/intrinsic-resolver/pseudo-parameter-values.ts': 'the entry point',
  'utils/aws-partition.ts': 'the partition table the entry point derives Partition and URLSuffix from',
  'synthesis/transient-stack-values.ts': 'gives no value: turns a transient value back into the Ref',
  'synthesis/macro-expander.ts': 'gives no value: names what an added parameter is turned back into',
  'synthesis/nested-macro-expansion.ts': "the top-level stack's own name, passed on to a nested stack",
  'assets/asset-redirect.ts': 'folds asset names in the spelling of the asset-manifest region',
  'assets/asset-manifest-loader.ts': 'asset manifest placeholders, a cx-api contract',
  'assets/file-asset-publisher.ts': 'asset manifest placeholders, a cx-api contract',
  'assets/docker-asset-publisher.ts': 'asset manifest placeholders, a cx-api contract',
  'deployment/intrinsic-resolver/cdk-cross-account-ref.ts':
    "the lookup role ARN's placeholder in the stack artifact, a cx-api contract",
  'local/ecs-task-resolver/role-arn.ts':
    "placeholders cdkd local run-task fills in a task role ARN (local-run-task/stack-account.ts)",
  'provisioning/providers/glue/ids-catalog.ts': 'gives no value: detects a Ref or Sub of the account',
};

/** A new shape inside an allowed file is a new site too. */
const ALLOWED_SHAPES: Readonly<Record<string, readonly string[]>> = {
  'assets/asset-manifest-loader.ts': ['placeholder regex'],
  'assets/asset-redirect.ts': ['placeholder regex', 'switch case'],
  'assets/docker-asset-publisher.ts': ['placeholder regex'],
  'assets/file-asset-publisher.ts': ['placeholder regex'],
  'deployment/intrinsic-resolver/cdk-cross-account-ref.ts': ['placeholder regex', 'placeholder split'],
  'deployment/intrinsic-resolver/pseudo-parameter-values.ts': ['bag field', 'equality ternary', 'switch case'],
  'local/ecs-task-resolver/role-arn.ts': ['placeholder constant'],
  'provisioning/providers/glue/ids-catalog.ts': ['placeholder constant'],
  'synthesis/macro-expander.ts': ['restore target'],
  'synthesis/nested-macro-expansion.ts': ['map set'],
  'synthesis/transient-stack-values.ts': ['restore target'],
  'utils/aws-partition.ts': ['bag shorthand'],
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('ratchet: no src file gives a pseudo parameter a value on its own', () => {
  const hits = new Map<string, Set<string>>();
  for (const path of sourceFiles(SRC)) {
    const rel = relative(SRC, path).split('\\').join('/');
    const text = readFileSync(path, 'utf8');
    for (const { shape, pattern } of VALUE_SHAPES) {
      if (pattern.test(text)) hits.set(rel, (hits.get(rel) ?? new Set()).add(shape));
    }
  }

  it('reads the real tree', () => {
    expect([...(hits.get('deployment/intrinsic-resolver/pseudo-parameter-values.ts') ?? [])]).toContain(
      'switch case'
    );
    expect([...(hits.get('local/ecs-task-resolver/role-arn.ts') ?? [])]).toContain(
      'placeholder constant'
    );
    expect([...(hits.get('deployment/intrinsic-resolver/pseudo-parameter-values.ts') ?? [])]).toContain(
      'bag field'
    );
  });

  it('finds a value-giving shape only in an allowed file', () => {
    const unlisted = [...hits.keys()].filter((rel) => !Object.hasOwn(ALLOWED, rel));
    expect(unlisted).toEqual([]);
  });

  it('finds in each allowed file only the shapes it was allowed', () => {
    const found = Object.fromEntries(
      Object.keys(ALLOWED).map((rel) => [rel, [...(hits.get(rel) ?? [])].sort()])
    );
    expect(found).toEqual(ALLOWED_SHAPES);
  });

  it('keeps no allowed file that no longer gives a value', () => {
    const stale = Object.keys(ALLOWED).filter((rel) => !hits.has(rel));
    expect(stale).toEqual([]);
  });

  it('catches each shape a new file could spell', () => {
    const planted: Record<string, string> = {
      'switch case': "switch (n) { case 'AWS::StackName': return name; }",
      'map entry': "new Map([['AWS::Region', region]])",
      'map set': "values.set('AWS::AccountId', id)",
      'placeholder regex': 'text.replace(/\\$\\{AWS::Region\\}/g, region)',
      'placeholder split': "text.split('${AWS::Partition}').join(partition)",
      'restore target': "{ pattern, ref: 'AWS::StackId' }",
      'equality return': "if (name === 'AWS::Region') return region;",
      'object key': "const bag = { 'AWS::Region': region };",
      'placeholder constant': "const ACCOUNT = '${AWS::AccountId}';",
      'bag field': 'const bag = { region, partition, urlSuffix: parts.urlSuffix };',
      'upstream bag': "import { derivePseudoParametersFromRegion } from 'cdk-local/internal';",
      'bag shorthand': 'const bag = { ...(region && { partition, urlSuffix }) };',
      'partition spread': 'const bag = { region, ...derivePartitionAndUrlSuffix(region) };',
      'placeholder replace': "text.replaceAll('${AWS::StackName}', stackName)",
      'equality ternary': "const value = name === 'AWS::Region' ? region : undefined;",
    };
    expect(Object.keys(planted).sort()).toEqual(VALUE_SHAPES.map((s) => s.shape).sort());
    for (const { shape, pattern } of VALUE_SHAPES) expect(pattern.test(planted[shape]!), shape).toBe(true);
    for (const detector of [
      "if (ref === 'AWS::NoValue') return ABSENT;",
      "if (key === 'Ref' && value === 'AWS::AccountId') return true;",
      "const NAMES = new Set([\n  'AWS::Region',\n  'AWS::Partition',\n]);",
      'interface Bag { readonly urlSuffix: string; }',
      'const { partition, urlSuffix } = derivePartitionAndUrlSuffix(region);',
      'const url = `https://${bucket}.s3.${region}.${urlSuffix}/${key}`;',
      'for (const { prefix, urlSuffix } of PARTITION_TABLE) {}',
      "const isStack = ref === 'AWS::StackId' ? true : false;",
      "import { derivePseudoParametersFromRegion } from '../local/intrinsic-image.js';",
    ]) {
      expect(VALUE_SHAPES.filter(({ pattern }) => pattern.test(detector)), detector).toEqual([]);
    }
  });
});
