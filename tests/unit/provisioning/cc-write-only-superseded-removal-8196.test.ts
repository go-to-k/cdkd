/**
 * go-to-k/cdkd#8196: a write-only removal a declared alternative sibling
 * supersedes in the same update is not refused (an `AWS::ApiGatewayV2::Api`
 * moved from an inline `Body` to `BodyS3Location`, go-to-k/cdkd#5264), while
 * a bare removal still is (go-to-k/cdkd#8081).
 *
 * - The instance through `DeployEngine.deploy` with the REAL `DiffCalculator`
 *   (both directions, and the bare / unchanged-sibling refusals), and through
 *   `cdkd diff`'s preview.
 * - Every group of `CC_WRITE_ONLY_ALTERNATIVES` × every ordered (removed,
 *   sibling) pair through the finder: superseded exactly when the sibling is
 *   sent and every other member is write-only; else the bare verdict.
 * - The rollback keep (`replay-cc-removal-keep.ts`), the plan check's mirror:
 *   a revert that re-sends an alternative keeps no superseded value, so it
 *   never sends both definitions.
 * - The population: every name-derived alternative candidate of the committed
 *   snapshots (a write-only, updatable top-level property and a sibling
 *   sharing its stem) is classified, so a refresh adding one fails.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import {
  CC_WRITE_ONLY_REMOVAL_REFUSED,
  CC_WRITE_ONLY_REMOVALS,
  findCcWriteOnlyRemovalRefusals,
} from '../../../src/provisioning/cc-write-only-removals.js';
import {
  CC_WRITE_ONLY_ALTERNATIVES,
  supersedingAlternative,
} from '../../../src/provisioning/cc-write-only-alternatives.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { previewTypeAndServiceTokenRefusals } from '../../../src/cli/commands/diff-recursive/refusals.js';
import {
  classifyCcRemovals,
  keepRecordedCcRemovals,
} from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';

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

const renderer = {
  start: vi.fn(),
  stop: vi.fn(),
  addTask: vi.fn(),
  removeTask: vi.fn(),
  updateTaskLabel: vi.fn(),
  printAbove: (write: () => void) => write(),
};
vi.mock('../../../src/utils/live-renderer.js', () => ({ getLiveRenderer: () => renderer }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: vi.fn(() =>
        Promise.reject(
          Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          })
        )
      ),
    },
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));

vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const ROOT = resolve(__dirname, '../../..');
const REGION = 'us-east-1';
const STACK = 'http-api-stack';
const API = 'AWS::ApiGatewayV2::Api';
const BASE = { Description: 'd', Tags: { k: 'v' } };
const BODY = { openapi: '3.0.1', info: { title: 'a', version: '1' }, paths: {} };
const LOCATION = { Bucket: 'defs-bucket', Key: 'defs/v1.json' };

type Provider = Record<string, ReturnType<typeof vi.fn>>;

function provider(): Provider {
  return {
    create: vi.fn(),
    delete: vi.fn().mockResolvedValue(undefined),
    getAttribute: vi.fn(),
    readCurrentState: vi.fn().mockResolvedValue(undefined),
    update: vi.fn((_id: string, physicalId: string) =>
      Promise.resolve({ physicalId, wasReplaced: false, attributes: {} })
    ),
  };
}

function record(props: Record<string, unknown>): ResourceState {
  return {
    physicalId: 'api123',
    resourceType: API,
    provisionedBy: 'cc-api',
    properties: props,
    attributes: {},
    dependencies: [],
  } as ResourceState;
}

function engineFor(p: Provider, recorded: Record<string, unknown>) {
  const state: StackState = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    outputs: {},
    lastModified: 0,
    resources: { R: record(recorded) },
  };
  const stateBackend = {
    getState: vi.fn().mockResolvedValue({ state: structuredClone(state), etag: 'e' }),
    saveState: vi.fn().mockResolvedValue('e2'),
  };
  return new DeployEngine(
    stateBackend as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as never,
    new DagBuilder(),
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(p),
      getProviderFor: vi.fn().mockReturnValue({ provider: p, provisionedBy: 'cc-api' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    } as never,
    { dryRun: false },
    REGION,
    {
      updateForStack: vi.fn().mockResolvedValue(undefined),
      prefetch: vi.fn().mockResolvedValue(undefined),
      lookup: vi.fn().mockResolvedValue(null),
      loadCount: 1,
      patchEntry: vi.fn().mockResolvedValue(undefined),
    } as never
  );
}

const template = (props: Record<string, unknown>): CloudFormationTemplate => ({
  Resources: { R: { Type: API, Properties: props } },
});

async function deployOutcome(
  recorded: Record<string, unknown>,
  desired: Record<string, unknown>
): Promise<{ error: (Error & { code?: string }) | undefined; p: Provider }> {
  const p = provider();
  try {
    await engineFor(p, recorded).deploy(STACK, template(desired));
    return { error: undefined, p };
  } catch (error) {
    return { error: error as Error & { code?: string }, p };
  }
}

beforeEach(() => vi.clearAllMocks());

describe('DeployEngine - a superseded write-only removal through Cloud Control (#8196)', () => {
  it('deploys a switch from Body to BodyS3Location (#5264), sending the update', async () => {
    const { error, p } = await deployOutcome(
      { ...BASE, Body: BODY },
      { ...BASE, BodyS3Location: LOCATION }
    );
    expect(error).toBeUndefined();
    expect(p['update']).toHaveBeenCalledTimes(1);
  });

  it('deploys the reverse switch, from BodyS3Location to Body', async () => {
    const { error, p } = await deployOutcome(
      { ...BASE, BodyS3Location: LOCATION },
      { ...BASE, Body: BODY }
    );
    expect(error).toBeUndefined();
    expect(p['update']).toHaveBeenCalledTimes(1);
  });

  it('still refuses a bare Body removal (#8081)', async () => {
    const { error, p } = await deployOutcome({ ...BASE, Body: BODY }, BASE);
    expect(error?.code).toBe(CC_WRITE_ONLY_REMOVAL_REFUSED);
    expect(error?.message).toContain(`R (${API}): Body is removed from the template`);
    expect(p['update']).not.toHaveBeenCalled();
  });

  it('still refuses a Body removal beside an UNCHANGED BodyS3Location, which sends nothing', async () => {
    const { error, p } = await deployOutcome(
      { ...BASE, Body: BODY, BodyS3Location: LOCATION },
      { ...BASE, BodyS3Location: LOCATION }
    );
    expect(error?.code).toBe(CC_WRITE_ONLY_REMOVAL_REFUSED);
    expect(error?.message).toContain('Body is removed from the template');
    expect(p['update']).not.toHaveBeenCalled();
  });

  it('still refuses another write-only removal in the same switch (FailOnWarnings)', async () => {
    const { error } = await deployOutcome(
      { ...BASE, Body: BODY, FailOnWarnings: true },
      { ...BASE, BodyS3Location: LOCATION }
    );
    expect(error?.code).toBe(CC_WRITE_ONLY_REMOVAL_REFUSED);
    expect(error?.message).toContain('FailOnWarnings is removed from the template');
    expect(error?.message).not.toContain('): Body is removed');
  });
});

describe("cdkd diff's preview does not block a superseded removal (#8196)", () => {
  const change = (rows: ResourceChange['propertyChanges']): ResourceChange => ({
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: API,
    desiredProperties: { ...BASE, BodyS3Location: LOCATION },
    propertyChanges: rows ?? [],
  });
  const removal = { path: 'Body', oldValue: BODY, newValue: undefined, requiresReplacement: false };
  const records = { R: record({ ...BASE, Body: BODY }) };
  const cc = () => ({ provisionedBy: 'cc-api' });

  it('blocks nothing beside the added BodyS3Location, and blocks the bare removal', () => {
    const added = { path: 'BodyS3Location', oldValue: undefined, newValue: LOCATION, requiresReplacement: false };
    const preview = (rows: ResourceChange['propertyChanges']) =>
      previewTypeAndServiceTokenRefusals(new Map([['R', change(rows)]]), records, (t) => t, cc as never)
        .blocking;
    expect(preview([removal, added])).toEqual([]);
    expect(preview([removal]).join('\n')).toContain('Body is removed from the template');
  });
});

/** The finder's verdict on removing `removed` of `type`, with `sent` changed to a new value. */
function refused(type: string, removed: string, sent?: string, desiredSent = true): boolean {
  const rows: NonNullable<ResourceChange['propertyChanges']> = [
    { path: removed, oldValue: 'v', newValue: undefined, requiresReplacement: false },
  ];
  if (sent !== undefined) {
    rows.push({ path: sent, oldValue: undefined, newValue: 'n', requiresReplacement: false });
  }
  const change = {
    logicalId: 'R',
    resourceType: type,
    changeType: 'UPDATE',
    desiredProperties: sent !== undefined && desiredSent ? { [sent]: 'n' } : {},
    propertyChanges: rows,
  } as ResourceChange;
  return (
    findCcWriteOnlyRemovalRefusals({
      changes: new Map([['R', change]]),
      stateResources: {
        R: { resourceType: type, physicalId: 'p', properties: { [removed]: 'v' } } as never,
      },
      routesToCloudControl: () => true,
    }).length > 0
  );
}

const writeOnlyTop = (type: string): Set<string> =>
  new Set((WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).map((path) => path[0]!));

describe('every alternative pair through the finder (#8196)', () => {
  const pairs = [...CC_WRITE_ONLY_ALTERNATIVES].flatMap(([type, groups]) =>
    groups.flatMap((group) =>
      group.flatMap((removed) =>
        group.filter((sent) => sent !== removed).map((sent) => [type, removed, sent, group] as const)
      )
    )
  );

  it('walks a population of the size the table carries (a floor, so an empty table fails)', () => {
    expect(pairs.length).toBeGreaterThanOrEqual(40);
  });

  /**
   * The pairs a third, read-back member blocks: a Step Functions state
   * machine's `DefinitionString`, which no patch drops. Written out, not
   * derived, so the walk does not restate the rule it checks.
   */
  const READ_BACK_BLOCKED = new Set([
    'AWS::StepFunctions::StateMachine -Definition +DefinitionS3Location',
    'AWS::StepFunctions::StateMachine -DefinitionS3Location +Definition',
  ]);

  it('lets a pair through exactly when the sibling is sent and no other member is read back', () => {
    const wrong: string[] = [];
    let superseded = 0;
    for (const [type, removed, sent, group] of pairs) {
      const bare = refused(type, removed);
      const expected = READ_BACK_BLOCKED.has(`${type} -${removed} +${sent}`) ? bare : false;
      if (!expected && bare) superseded++;
      if (refused(type, removed, sent) !== expected) wrong.push(`${type} -${removed} +${sent}`);
      // A sibling the resolved desired bag lacks (a condition-collapsed value) supersedes nothing.
      if (refused(type, removed, sent, false) !== bare) wrong.push(`${type} -${removed} +${sent} (undeclared)`);
    }
    expect(wrong).toEqual([]);
    // Pairs whose bare removal is refused and which the sibling now lets through.
    expect(superseded).toBeGreaterThanOrEqual(15);
  });

  it('lets the #8196 instance through, both directions, and refuses each bare removal', () => {
    expect(refused(API, 'Body')).toBe(true);
    expect(refused(API, 'BodyS3Location')).toBe(true);
    expect(refused(API, 'Body', 'BodyS3Location')).toBe(false);
    expect(refused(API, 'BodyS3Location', 'Body')).toBe(false);
    // A sibling that is not an alternative lifts nothing.
    expect(refused(API, 'Body', 'Description')).toBe(true);
    // The removed property never supersedes itself.
    expect(supersedingAlternative(API, 'Body', () => true)).toBe('BodyS3Location');
  });

  it('lets a secret switch between SecretString and GenerateSecretString through, both directions (#8241)', () => {
    const SECRET = 'AWS::SecretsManager::Secret';
    expect(refused(SECRET, 'SecretString')).toBe(true);
    expect(refused(SECRET, 'GenerateSecretString')).toBe(true);
    expect(refused(SECRET, 'SecretString', 'GenerateSecretString')).toBe(false);
    expect(refused(SECRET, 'GenerateSecretString', 'SecretString')).toBe(false);
    expect(refused(SECRET, 'SecretString', 'Description')).toBe(true);
  });

  it.each([
    ['an Fn::If', { 'Fn::If': ['C', LOCATION, { Ref: 'AWS::NoValue' }] }],
    ['an Fn::FindInMap', { 'Fn::FindInMap': ['M', 'k', 'v', { DefaultValue: { Ref: 'AWS::NoValue' } }] }],
    ['a Ref to AWS::NoValue', { Ref: 'AWS::NoValue' }],
  ])('supersedes nothing with %s sibling, which may resolve to no value', (_label, value) => {
    const change = (desired: unknown): ResourceChange => ({
      logicalId: 'R',
      resourceType: API,
      changeType: 'UPDATE',
      desiredProperties: { BodyS3Location: desired },
      propertyChanges: [
        { path: 'Body', oldValue: BODY, newValue: undefined, requiresReplacement: false },
        { path: 'BodyS3Location', oldValue: undefined, newValue: desired, requiresReplacement: false },
      ],
    });
    const find = (desired: unknown) =>
      findCcWriteOnlyRemovalRefusals({
        changes: new Map([['R', change(desired)]]),
        stateResources: { R: record({ Body: BODY }) },
        routesToCloudControl: () => true,
      }).map((row) => row.property);
    expect(find(value)).toEqual(['Body']);
    // A plain intrinsic (a parameter's Ref inside) always resolves: it supersedes.
    expect(find({ Bucket: { Ref: 'P' }, Key: 'k' })).toEqual([]);
    // So does an Fn::If between two definitions, and a lookup with no NoValue default.
    expect(find({ 'Fn::If': ['C', LOCATION, { Bucket: 'b2', Key: 'k2' }] })).toEqual([]);
    expect(find({ 'Fn::FindInMap': ['M', 'k', 'v'] })).toEqual([]);
    expect(find({ 'Fn::FindInMap': ['M', 'k', 'v', { DefaultValue: LOCATION }] })).toEqual([]);
  });

  it('lets a Bedrock flow switch DefinitionString -> DefinitionS3Location through: the patch drops the read-back Definition', () => {
    const flow = 'AWS::Bedrock::Flow';
    expect(refused(flow, 'DefinitionString')).toBe(true);
    expect(refused(flow, 'DefinitionString', 'DefinitionS3Location')).toBe(false);
    // Through the finder, a Definition spelled Ref AWS::NoValue declares nothing.
    const viaFinder = (definition: unknown) =>
      findCcWriteOnlyRemovalRefusals({
        changes: new Map([
          [
            'R',
            {
              logicalId: 'R',
              resourceType: flow,
              changeType: 'UPDATE',
              desiredProperties: { DefinitionS3Location: LOCATION, Definition: definition },
              propertyChanges: [
                { path: 'DefinitionString', oldValue: 'v', newValue: undefined, requiresReplacement: false },
                { path: 'DefinitionS3Location', oldValue: undefined, newValue: LOCATION, requiresReplacement: false },
              ],
            } as ResourceChange,
          ],
        ]),
        stateResources: {
          R: { resourceType: flow, physicalId: 'p', properties: { DefinitionString: 'v' } } as never,
        },
        routesToCloudControl: () => true,
      }).map((row) => row.property);
    expect(viaFinder({ Ref: 'AWS::NoValue' })).toEqual([]);
    expect(viaFinder({ nodes: [] })).toEqual(['DefinitionString']);
    // Declaring Definition too keeps it in the model beside the sibling: refused.
    const declared = (k: string) => k === 'DefinitionS3Location' || k === 'Definition';
    expect(
      supersedingAlternative(flow, 'DefinitionString', (k) => k === 'DefinitionS3Location', declared)
    ).toBeUndefined();
  });

  it('applies to a read-back-omitted removal (#8171) on the plan and on the revert alike', () => {
    // An unmeasured removal: a measured row decides before this check does.
    const resolver = 'AWS::AppSync::Resolver';
    const proven = {
      resourceType: resolver,
      physicalId: 'arn',
      provisionedBy: 'cc-api',
      properties: { RequestMappingTemplate: 'x' },
      ccReadModelOmittedKeys: ['RequestMappingTemplate'],
    } as unknown as ResourceState;
    const plan = (sent?: string) =>
      findCcWriteOnlyRemovalRefusals({
        changes: new Map([
          [
            'R',
            {
              logicalId: 'R',
              resourceType: resolver,
              changeType: 'UPDATE',
              propertyChanges: [
                { path: 'RequestMappingTemplate', oldValue: 'x', newValue: undefined, requiresReplacement: false },
                ...(sent === undefined
                  ? []
                  : [{ path: sent, oldValue: undefined, newValue: 's3://b/k', requiresReplacement: false }]),
              ],
            } as ResourceChange,
          ],
        ]),
        stateResources: { R: proven },
        routesToCloudControl: () => true,
      }).map((row) => row.property);
    expect(plan()).toEqual(['RequestMappingTemplate']);
    expect(plan('RequestMappingTemplateS3Location')).toEqual([]);
    const revert = (restored: Record<string, unknown>) =>
      classifyCcRemovals(resolver, restored, { RequestMappingTemplate: 'x' }, undefined, [], true, proven)
        .readbackOmitted;
    expect(revert({})).toEqual(['RequestMappingTemplate']);
    expect(revert({ RequestMappingTemplateS3Location: 's3://b/k' })).toEqual([]);
  });

  it('keeps a group with a read-back member superseded only by that member', () => {
    const sfn = 'AWS::StepFunctions::StateMachine';
    expect(writeOnlyTop(sfn).has('DefinitionString')).toBe(false);
    expect(supersedingAlternative(sfn, 'Definition', (s) => s === 'DefinitionString')).toBe(
      'DefinitionString'
    );
    // DefinitionString would reach the handler from the read model beside it.
    expect(supersedingAlternative(sfn, 'Definition', (s) => s === 'DefinitionS3Location')).toBe(
      undefined
    );
  });
});

/** Suffixes an inline body / location / URL spelling of one definition ends with. */
const SUFFIXES = [
  'S3Location', 'S3Uri', 'S3Url', 'S3Path', 'URL', 'URI', 'Url', 'Uri', 'Location', 'Body',
  'String', 'Content', 'Data', 'Markdown', 'Repository', 'Path', 'Source', 'Details',
];
/**
 * A spelling that asks the service to make the value instead (`Generate` +
 * the inline property's name, a secret's `GenerateSecretString`, #8241).
 */
const PREFIXES = ['Generate'];
const stem = (name: string): string => {
  const prefix = PREFIXES.find((p) => name.startsWith(p) && name.length > p.length);
  const bare = prefix === undefined ? name : name.slice(prefix.length);
  const suffix = SUFFIXES.find((s) => bare.endsWith(s) && bare.length > s.length);
  return (suffix === undefined ? bare : bare.slice(0, -suffix.length)).toLowerCase();
};

/**
 * Name-derived pairs no group holds, with why.
 */
const NOT_ALTERNATIVES: ReadonlyMap<string, string> = new Map<string, string>([
  // Alternatives, but a nested stack never routes through Cloud Control
  // (NestedStackProvider disables the fallback), so no removal reaches here.
  ['AWS::CloudFormation::Stack StackPolicyURL StackPolicyBody', 'never on Cloud Control'],
  ['AWS::CloudFormation::Stack TemplateURL TemplateBody', 'never on Cloud Control'],
  // Alternatives, but both siblings are create-only: sending one replaces the
  // workflow, which the finder already leaves alone, so no group is needed.
  ['AWS::Omics::Workflow readmeMarkdown readmePath', 'create-only sibling'],
  ['AWS::Omics::Workflow readmeMarkdown readmeUri', 'create-only sibling'],
  ['AWS::Omics::WorkflowVersion readmeMarkdown readmePath', 'create-only sibling'],
  ['AWS::Omics::WorkflowVersion readmeMarkdown readmeUri', 'create-only sibling'],
]);

describe('the alternative population (#8196)', () => {
  const readTypes = (file: string): Record<string, ReadonlyArray<readonly string[]>> =>
    (JSON.parse(readFileSync(join(ROOT, 'tests/fixtures', file), 'utf8')) as { types: never })
      .types;
  const top = readTypes('cfn-registry-top-level-properties.json');
  const createOnly = readTypes('cfn-registry-create-only-paths.json');
  const readOnly = readTypes('cfn-registry-read-only-paths.json');
  const topLevel = (paths: ReadonlyArray<readonly string[]> | undefined): string[] =>
    (paths ?? []).filter((p) => p.length === 1).map((p) => p[0]!);

  /** `Type Removed Sibling` for every write-only updatable property and a stem-sharing sibling. */
  const candidates: string[] = [];
  for (const [type] of WRITE_ONLY_PATHS_SNAPSHOT) {
    const fixed = new Set([...topLevel(createOnly[type]), ...topLevel(readOnly[type])]);
    const readOnlyKeys = new Set(topLevel(readOnly[type]));
    const siblings = topLevel(top[type]).filter((s) => !readOnlyKeys.has(s));
    for (const removed of [...writeOnlyTop(type)].sort()) {
      if (fixed.has(removed)) continue;
      for (const sibling of siblings) {
        if (sibling !== removed && stem(sibling) === stem(removed)) {
          candidates.push(`${type} ${removed} ${sibling}`);
        }
      }
    }
  }

  it('derives a population of the size the snapshots carry (a floor, so a dead parser fails)', () => {
    expect(candidates.length).toBeGreaterThanOrEqual(20);
    expect(candidates).toContain(`${API} Body BodyS3Location`);
    expect(candidates).toContain('AWS::SecretsManager::Secret GenerateSecretString SecretString');
  });

  it('keeps the groups the stem walk cannot find, documented by their schema descriptions', () => {
    // Written out: dropping one of these rows escapes the candidate walk.
    const pinned: [string, string[]][] = [
      ['AWS::AppSync::ChannelNamespace', ['CodeHandlers', 'CodeS3Location']],
      ['AWS::DevOpsAgent::Asset', ['Files', 'Zip']],
      ['AWS::Route53GlobalResolver::FirewallDomainList', ['DomainFileUrl', 'Domains']],
      ['AWS::Route53Resolver::FirewallDomainList', ['DomainFileUrl', 'Domains']],
      ['AWS::Config::ConformancePack', ['TemplateBody', 'TemplateS3Uri', 'TemplateSSMDocumentDetails']],
    ];
    for (const [type, group] of pinned) {
      expect(CC_WRITE_ONLY_ALTERNATIVES.get(type), type).toContainEqual(group);
    }
  });

  it('classifies every candidate: one alternative group, or a named non-alternative', () => {
    const unclassified = candidates.filter((key) => {
      const [type, removed, sibling] = key.split(' ') as [string, string, string];
      const grouped = (CC_WRITE_ONLY_ALTERNATIVES.get(type) ?? []).some(
        (group) => group.includes(removed) && group.includes(sibling)
      );
      return !grouped && !NOT_ALTERNATIVES.has(key);
    });
    expect(
      unclassified,
      'Name-derived alternative candidates CC_WRITE_ONLY_ALTERNATIVES ' +
        '(src/provisioning/cc-write-only-alternatives.ts) does not classify. Read the registry ' +
        'schema: add the pair to its group when one supersedes the other, else name it here:'
    ).toEqual([]);
    expect([...NOT_ALTERNATIVES.keys()].filter((key) => !candidates.includes(key))).toEqual([]);
  });

  // A bare removal is refused on measured evidence (#8310). Only these
  // specific replacements still supply a complete alternative to the handler.
  const replacements: [string, string, string][] = [
    ['AWS::SecretsManager::Secret', 'GenerateSecretString', 'SecretString'],
    ['AWS::SecretsManager::Secret', 'SecretString', 'GenerateSecretString'],
    ['AWS::ApiGateway::RestApi', 'Body', 'BodyS3Location'],
    ['AWS::ApiGateway::RestApi', 'BodyS3Location', 'Body'],
    ['AWS::ApiGatewayV2::Api', 'Body', 'BodyS3Location'],
    ['AWS::ApiGatewayV2::Api', 'BodyS3Location', 'Body'],
    ['AWS::KinesisFirehose::DeliveryStream', 'S3DestinationConfiguration', 'ExtendedS3DestinationConfiguration'],
    ['AWS::KinesisFirehose::DeliveryStream', 'ExtendedS3DestinationConfiguration', 'S3DestinationConfiguration'],
    ['AWS::StepFunctions::StateMachine', 'Definition', 'DefinitionString'],
    ['AWS::StepFunctions::StateMachine', 'DefinitionS3Location', 'DefinitionString'],
    ['AWS::AppSync::ChannelNamespace', 'CodeS3Location', 'CodeHandlers'],
    ['AWS::AppSync::FunctionConfiguration', 'RequestMappingTemplateS3Location', 'RequestMappingTemplate'],
    ['AWS::AppSync::FunctionConfiguration', 'ResponseMappingTemplateS3Location', 'ResponseMappingTemplate'],
    ['AWS::AppSync::Resolver', 'RequestMappingTemplateS3Location', 'RequestMappingTemplate'],
    ['AWS::AppSync::Resolver', 'ResponseMappingTemplateS3Location', 'ResponseMappingTemplate'],
    ['AWS::AppSync::Resolver', 'CodeS3Location', 'Code'],
  ];

  it.each(replacements)('refuses %s.%s alone but accepts a new %s', (type, removed, sent) => {
    expect(CC_WRITE_ONLY_REMOVALS.get(type)?.[removed]?.verdict).toBe('refuse');
    expect(refused(type, removed)).toBe(true);
    expect(refused(type, removed, sent)).toBe(false);
    expect(refused(type, removed, sent, false)).toBe(true);
  });

  it('holds each group to real top-level properties, at least one write-only, no unexpected measured refusal', () => {
    const bad: string[] = [];
    for (const [type, groups] of CC_WRITE_ONLY_ALTERNATIVES) {
      const keys = new Set(topLevel(top[type]));
      for (const group of groups) {
        if (group.length < 2 || new Set(group).size !== group.length) bad.push(`${type} ${group}`);
        if (!group.some((m) => writeOnlyTop(type).has(m))) bad.push(`${type} ${group} (no write-only)`);
        for (const member of group) {
          if (!keys.has(member)) bad.push(`${type}.${member} (unknown)`);
          const replacement = replacements.find(([t, key]) => t === type && key === member);
          if (
            (!replacement || !group.includes(replacement[2]) ||
              (type === 'AWS::StepFunctions::StateMachine'
                ? group.length !== 3 || !group.includes('DefinitionS3Location') || !group.includes('Definition')
                : group.length !== 2)) &&
            CC_WRITE_ONLY_REMOVALS.get(type)?.[member]?.verdict === 'refuse'
          ) {
            bad.push(`${type}.${member} (measured refusal)`);
          }
        }
      }
      // One group per property.
      const all = groups.flat();
      if (new Set(all).size !== all.length) bad.push(`${type} (a property in two groups)`);
    }
    expect(bad).toEqual([]);
  });
});

describe('the rollback keep judges a superseded revert as the plan check does (#8196)', () => {
  const res = (props: Record<string, unknown>): ResourceState => ({ ...record(props) });
  const keep = (restored: Record<string, unknown>, removedFrom: Record<string, unknown>) =>
    classifyCcRemovals(API, restored, removedFrom, undefined, [], true).keep;

  it('keeps nothing when the revert re-sends the alternative, either direction', () => {
    expect(keep({ ...BASE, Body: BODY }, { ...BASE, BodyS3Location: LOCATION })).toEqual([]);
    expect(keep({ ...BASE, BodyS3Location: LOCATION }, { ...BASE, Body: BODY })).toEqual([]);
  });

  it('still keeps a bare removal, and one beside an unchanged alternative', () => {
    expect(keep(BASE, { ...BASE, Body: BODY })).toEqual(['Body']);
    expect(
      keep({ ...BASE, BodyS3Location: LOCATION }, { ...BASE, Body: BODY, BodyS3Location: LOCATION })
    ).toEqual(['Body']);
  });

  it('restores one definition on a completed revert of the #5264 switch, warning nothing', () => {
    const warn = vi.fn();
    const out = keepRecordedCcRemovals({
      logicalId: 'R',
      resourceType: API,
      restored: res({ ...BASE, Body: BODY }),
      current: res({ ...BASE, BodyS3Location: LOCATION }),
      warn,
      viaCloudControl: true,
    });
    expect(out.properties).toEqual({ ...BASE, Body: BODY });
    expect(warn).not.toHaveBeenCalled();
  });

  it('agrees with the plan check on every alternative pair', () => {
    const wrong: string[] = [];
    for (const [type, groups] of CC_WRITE_ONLY_ALTERNATIVES) {
      for (const group of groups) {
        for (const removed of group) {
          for (const sent of group.filter((m) => m !== removed)) {
            const kept = classifyCcRemovals(type, { [sent]: 'n' }, { [removed]: 'v' }, undefined, [], true)
              .keep.includes(removed);
            if (kept !== refused(type, removed, sent)) wrong.push(`${type} -${removed} +${sent}`);
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});
