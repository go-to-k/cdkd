/**
 * go-to-k/cdkd#8152: `cdkd diff` exits 3 (a `blocking` reason) only for a
 * refusal the deploy is certain to make. A row on a `Condition` the diff
 * could not settle (here an unbound parameter) is pruned by the deploy when
 * the condition is false, so its refusal is a warning hedged on the condition.
 * #8100 partitioned the plan refusals `previewTypeAndServiceTokenRefusals`
 * makes; the `--replace-resource` plan, `--update-policy` and the orphan
 * adoption preview blocked without it.
 *
 * Every blocking source of `computeStackDiff` x {settled, unsettled}, end to
 * end through the REAL `computeStackDiff` and `DiffCalculator`. The last
 * block reads `compute-stack-diff.ts` and fails on a blocking source this
 * table does not drive, so a new source cannot skip the partition unseen.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { buildDiffTree, computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import type { ComputeStackDiffOptions } from '../../../src/cli/commands/diff-recursive/types.js';
import type { CloudFormationTemplate, TemplateResource } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { getLogger } from '../../../src/utils/logger.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { registerAllProviders } from '../../../src/provisioning/register-providers.js';
import * as providerClasses from '../../../src/provisioning/provider-classes.js';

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

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('../deployment/_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

function preflightRegistry(): ProviderRegistry {
  const registry = new ProviderRegistry();
  registerAllProviders(registry, providerClasses);
  return registry;
}

const STACK = 'condition-partition-stack';
const REGION = 'us-east-1';
const ASG = 'AWS::AutoScaling::AutoScalingGroup';
const PARAM_TYPE = 'AWS::SSM::Parameter';
const LT = (version: string) => ({ LaunchTemplateId: 'lt-0abc', Version: version });

const rec = (resourceType: string, properties: Record<string, unknown>): ResourceState =>
  ({
    physicalId: `p-${resourceType}`,
    resourceType,
    properties,
    observedProperties: properties,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  }) as ResourceState;

/** One blocking source: the row it refuses, and a needle from its refusal. */
interface Source {
  /** The variable `compute-stack-diff.ts` spreads into `blocking` for it. */
  site: string;
  /** The refused row, without its `Condition`. */
  resource: TemplateResource;
  others?: Record<string, TemplateResource>;
  /** Parameters beside `Flag`. */
  parameters?: Record<string, unknown>;
  record?: ResourceState;
  orphan?: ResourceState;
  options: ComputeStackDiffOptions;
  needle: string;
  /** How its hedged warning starts, when not `If condition Gate holds on deploy:`. */
  hedge?: string;
}

const TABLE = 'AWS::DynamoDB::Table';
const table = (key: string) => ({
  TableName: 'tbl',
  BillingMode: 'PAY_PER_REQUEST',
  AttributeDefinitions: [{ AttributeName: key, AttributeType: 'S' }],
  KeySchema: [{ AttributeName: key, KeyType: 'HASH' }],
});
const PARAM = { Name: 'p', Type: 'String', Value: 'v' };

const SOURCES: Source[] = [
  {
    site: 'orphanSplice',
    resource: { Type: 'AWS::S3::Bucket', Properties: { BucketName: 'kept' } },
    orphan: rec('AWS::S3::Bucket', { BucketName: 'kept' }),
    options: {
      // The planner's refusal for each record it is handed, as
      // `planOrphanAdoption` words one another stack's record holds.
      previewOrphanAdoption: async (state) => ({
        adopted: {},
        refusals: (state.orphans ?? []).map(
          (o) => `${o.logicalId}: kept is already recorded by another cdkd stack.`
        ),
      }),
    },
    needle: 'R: kept is already recorded by another cdkd stack.',
  },
  {
    site: 'planned',
    resource: { Type: PARAM_TYPE, Properties: PARAM },
    record: rec(PARAM_TYPE, PARAM),
    options: { replaceResources: new Set(['R']) },
    needle: '--replace-resource R: this deploy changes no property of R',
  },
  {
    site: 'plan',
    // A nested stack row whose Type changed (go-to-k/cdkd#3453).
    resource: { Type: PARAM_TYPE, Properties: PARAM },
    record: rec('AWS::CloudFormation::Stack', { TemplateURL: 'https://example.com/a.json' }),
    options: {},
    needle: 'AWS::CloudFormation::Stack',
  },
  {
    site: 'updatePolicy',
    resource: {
      Type: ASG,
      Properties: { MinSize: '1', MaxSize: '2', LaunchTemplate: LT('2') },
      UpdatePolicy: { AutoScalingReplacingUpdate: { WillReplace: true } },
    } as TemplateResource,
    record: rec(ASG, { MinSize: '1', MaxSize: '2', LaunchTemplate: LT('1') }),
    options: {
      updatePolicy: true,
      createRouteOf: () => ({ provisionedBy: 'cc-api' }) as never,
    },
    needle: 'would be created through Cloud Control',
  },
  {
    site: 'preflight',
    // A custom resource passing a secure dynamic reference (go-to-k/cdkd#8796).
    resource: {
      Type: 'Custom::Probe',
      Properties: {
        ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:x',
        Secret: '{{resolve:secretsmanager:probe-secret}}',
      },
    },
    options: { preflight: { registry: preflightRegistry() } },
    needle: 'secure dynamic reference',
  },
  {
    site: 'cycle',
    resource: { Type: PARAM_TYPE, Properties: PARAM, DependsOn: 'Other' },
    others: { Other: { Type: PARAM_TYPE, Properties: { ...PARAM, Name: 'o' }, DependsOn: 'R' } },
    options: { preflight: { registry: preflightRegistry() } },
    needle: 'ircular',
    hedge: 'Depending on a condition this diff could not settle:',
  },
  {
    site: 'flagged',
    // Refused at the plan unless a flag lifts it, judged as `cdkd validate` does.
    resource: { Type: TABLE, Properties: table('b') },
    record: rec(TABLE, table('a')),
    options: { preflight: { registry: preflightRegistry(), withoutFlags: true } },
    needle: '--force-stateful-recreation',
    hedge: 'cdkd deploy refuses this stateful replacement',
  },
  {
    site: 'respelling',
    // An earlier cdkd wrote the Number `007` as `7` (go-to-k/cdkd#9493).
    resource: { Type: 'AWS::SQS::Queue', Properties: { QueueName: { 'Fn::Sub': 'q-${N}' } } },
    parameters: { N: { Type: 'Number', Default: '007' } },
    record: rec('AWS::SQS::Queue', { QueueName: 'q-7' }),
    options: {},
    needle: 'cdkd refuses to replace R: QueueName differs',
  },
];

/** Refuses the whole stack, not a row on a condition; `diff-binding-parity-8903` drives it. */
const STACK_LEVEL_SITES = ['binding'];

/** `R` on condition `Gate`, settled (the parameter has a default) or not (unbound). */
function caseOf(source: Source, settled: boolean): { state: StackState; template: CloudFormationTemplate } {
  const template = {
    Parameters: {
      Flag: { Type: 'String', ...(settled && { Default: 'on' }) },
      ...source.parameters,
    },
    Conditions: { Gate: { 'Fn::Equals': [{ Ref: 'Flag' }, 'on'] } },
    Resources: { R: { ...source.resource, Condition: 'Gate' }, ...source.others },
  } as unknown as CloudFormationTemplate;
  const state: StackState = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    resources: source.record ? { R: source.record } : {},
    ...(source.orphan && {
      orphans: [{ logicalId: 'R', orphanedAt: 1, state: source.orphan }],
    }),
    outputs: {},
    lastModified: 0,
  } as StackState;
  return { state, template };
}

const warns = (): string[] =>
  (getLogger().warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));

async function diff(source: Source, settled: boolean) {
  const { state, template } = caseOf(source, settled);
  const backend = { getState: async () => ({ state, etag: 'e' }) } as unknown as S3StateBackend;
  return computeStackDiff(
    structuredClone(state),
    template,
    REGION,
    STACK,
    backend,
    new DiffCalculator(),
    // An unbound `Flag` would refuse the stack; one a parent supplies later only unsettles `Gate`.
    { ...source.options, ...(!settled && { parentUnresolvedParameters: new Set(['Flag']) }) }
  );
}

describe('every blocking source of cdkd diff x a condition it could or could not settle (go-to-k/cdkd#8152)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(SOURCES.map((s) => [s.site, s] as const))(
    '%s blocks on a settled condition (premise: the source refuses)',
    async (_site, source) => {
      const result = await diff(source, true);
      expect(result.blocking.some((b) => b.includes(source.needle))).toBe(true);
      expect(warns().some((w) => w.startsWith('If condition Gate holds on deploy:'))).toBe(false);
    }
  );

  it.each(SOURCES.map((s) => [s.site, s] as const))(
    '%s only warns, hedged on the condition, when it is unsettled',
    async (_site, source) => {
      const result = await diff(source, false);
      expect(result.blocking).toEqual([]);
      expect(
        warns().some(
          (w) =>
            w.startsWith(source.hedge ?? 'If condition Gate holds on deploy:') &&
            w.includes(source.needle)
        )
      ).toBe(true);
    }
  );

  it('a hedged --replace-resource target promotes no reader and is not shown replaced', async () => {
    const source = SOURCES.find((s) => s.site === 'planned')!;
    const { state, template } = caseOf(source, false);
    // A reader whose create-only FunctionName reads the target: the diff
    // promotes it to a replacement while the target is planned as replaced.
    const perm = { Action: 'lambda:InvokeFunction', Principal: 'sns.amazonaws.com' };
    template.Resources['Perm'] = {
      Type: 'AWS::Lambda::Permission',
      Properties: { ...perm, FunctionName: { Ref: 'R' } },
    };
    state.resources['Perm'] = {
      ...rec('AWS::Lambda::Permission', { ...perm, FunctionName: 'p-AWS::SSM::Parameter' }),
      dependencies: ['R'],
    } as ResourceState;
    const backend = { getState: async () => ({ state, etag: 'e' }) } as unknown as S3StateBackend;
    const { changes, blocking } = await computeStackDiff(
      structuredClone(state),
      template,
      REGION,
      STACK,
      backend,
      new DiffCalculator(),
      source.options
    );
    expect(blocking).toEqual([]);
    for (const id of ['R', 'Perm']) {
      expect(changes.get(id)?.changeType).toBe('NO_CHANGE');
    }
  });
});

describe("an adopted record's torn properties map on an unsettled condition (go-to-k/cdkd#8152 review)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['settled: blocks', true],
    ['unsettled: only warns, hedged', false],
  ])('%s', async (_label, settled) => {
    const torn = { ...rec('AWS::S3::Bucket', {}), properties: 'torn' } as unknown as ResourceState;
    const source: Source = {
      ...SOURCES.find((s) => s.site === 'orphanSplice')!,
      orphan: rec('AWS::S3::Bucket', { BucketName: 'kept' }),
      options: { previewOrphanAdoption: async () => ({ adopted: { R: torn }, refusals: [] }) },
    };
    const { state, template } = caseOf(source, settled);
    const backend = { getState: async () => ({ state, etag: 'e' }) } as unknown as S3StateBackend;
    const result = await computeStackDiff(
      structuredClone(state),
      template,
      REGION,
      STACK,
      backend,
      new DiffCalculator(),
      source.options
    );
    const needle = "hold a 'properties' map that cannot be read";
    // A top-level-only refusal (`deployRefusals`, which `buildDiffTree` gates).
    expect(result.deployRefusals.some((b) => b.includes(needle))).toBe(settled);
    expect(
      warns().some((w) => w.startsWith('If condition Gate holds on deploy:') && w.includes(needle))
    ).toBe(!settled);
  });
});

describe('the table drives every blocking source compute-stack-diff.ts has', () => {
  const source = readFileSync(
    new URL('../../../src/cli/commands/diff-recursive/compute-stack-diff.ts', import.meta.url),
    'utf8'
  );
  // `node-refusals.ts`'s previews, which compute-stack-diff.ts takes as `refused`.
  const nodeRefusals = readFileSync(
    new URL('../../../src/cli/commands/diff-recursive/node-refusals.ts', import.meta.url),
    'utf8'
  );
  // `let { blocking } = <site>;` and every `...<site>.blocking` spread.
  const spreads = (text: string) => [...text.matchAll(/\.\.\.(\w+)\.blocking\b/g)].map((m) => m[1]!);
  const sites = new Set([
    ...[...source.matchAll(/let \{ blocking \} = (\w+);/g)].map((m) => m[1]!),
    ...spreads(source).flatMap((site) => (site === 'refused' ? spreads(nodeRefusals) : [site])),
  ]);
  // The sum of `preflight` and `cycle`, both listed on their own.
  sites.delete('gated');

  it('finds the sources (floor)', () => {
    expect(sites.has('refused')).toBe(false);
    expect(sites.size).toBeGreaterThanOrEqual(5);
  });

  it('has a row for each, and no other assignment to blocking', () => {
    expect([...sites].sort()).toEqual([...SOURCES.map((s) => s.site), ...STACK_LEVEL_SITES].sort());
    const assignments = [...source.matchAll(/^\s*(?:let \{ )?blocking\b[^\n]*/gm)].map((m) => m[0].trim());
    for (const line of assignments) {
      expect(line).toMatch(/^(let \{ blocking \} = orphanSplice;|blocking = \[(?:\.\.\.binding\.blocking, )?\.\.\.blocking, \.\.\.\w+\.blocking\];|blocking,|blocking: shown\.blocking,)$/);
    }
  });
});

describe('a nested child previews the deploy pre-flight only when its engine runs (go-to-k/cdkd#8796)', () => {
  const SECRET_CR = {
    Type: 'Custom::Probe',
    Properties: {
      ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:x',
      Secret: '{{resolve:secretsmanager:probe-secret}}',
    },
  } as TemplateResource;

  async function nestedDiff(ssmNameHeal: 'apply' | 'pending') {
    const state = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: REGION,
      stackName: STACK,
      resources: { R: rec('Custom::Probe', SECRET_CR.Properties as Record<string, unknown>) },
      outputs: {},
      lastModified: 0,
    } as StackState;
    const backend = { getState: async () => ({ state, etag: 'e' }) } as unknown as S3StateBackend;
    return computeStackDiff(
      structuredClone(state),
      { Resources: { R: SECRET_CR } } as CloudFormationTemplate,
      REGION,
      STACK,
      backend,
      new DiffCalculator(),
      { preflight: { registry: preflightRegistry() }, ssmNameHeal }
    );
  }

  it('skips a child under a row the deploy leaves alone (no engine runs)', async () => {
    const result = await nestedDiff('pending');
    expect(result.blocking.join('\n')).not.toContain('secure dynamic reference');
  });

  it('refuses a child whose engine the deploy runs, unchanged rows included', async () => {
    const result = await nestedDiff('apply');
    expect(result.blocking.join('\n')).toContain('secure dynamic reference');
  });
});

describe('a nested child previews the pre-flight as the deploy reaches it (go-to-k/cdkd#8796)', () => {
  const CR = {
    Type: 'Custom::Probe',
    Properties: {
      ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:x',
      Secret: '{{resolve:secretsmanager:probe-secret}}',
    },
  };
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cdkd-8796-child-'));
    writeFileSync(join(dir, 'child.json'), JSON.stringify({ Resources: { Cr: CR } }));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (input: {
    row: Record<string, unknown>;
    conditions?: Record<string, unknown>;
    parameters?: Record<string, unknown>;
    states?: Record<string, StackState>;
  }) =>
    buildDiffTree({
      stackName: 'S',
      displayName: 'S',
      region: REGION,
      template: {
        ...(input.parameters && { Parameters: input.parameters }),
        ...(input.conditions && { Conditions: input.conditions }),
        Resources: {
          Child: {
            Type: 'AWS::CloudFormation::Stack',
            Metadata: { 'aws:asset:path': 'child.json' },
            ...input.row,
          },
        },
      } as unknown as CloudFormationTemplate,
      nestedTemplates: { Child: join(dir, 'child.json') },
      recursive: true,
      stateBackend: {
        getState: async (name: string) =>
          input.states?.[name] ? { state: input.states[name], etag: 'e' } : null,
      } as unknown as S3StateBackend,
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
      preflight: { registry: preflightRegistry() },
    });
  const shows = (node: unknown) => JSON.stringify(node).includes('secure dynamic reference');

  it.each(['Gate', 'constructor'])(
    'warns, naming parent row condition %s the diff could not settle, and blocks once it is settled',
    async (name) => {
      const gated = (settled: boolean) => ({
        row: { Condition: name, Properties: {} },
        parameters: { Flag: { Type: 'String', ...(settled && { Default: 'on' }) } },
        conditions: { [name]: { 'Fn::Equals': [{ Ref: 'Flag' }, 'on'] } },
      });
      vi.clearAllMocks();
      expect(shows(await run(gated(false)))).toBe(false);
      expect(warns().join('\n')).toMatch(
        new RegExp(`If condition ${name} holds on deploy: .*secure dynamic reference`)
      );
      expect(shows(await run(gated(true)))).toBe(true);
    }
  );

  it('previews a child whose parent row the deploy updates, not one it leaves alone', async () => {
    const states = (recordedRow: Record<string, unknown>): Record<string, StackState> => ({
      S: {
        stackName: 'S',
        region: REGION,
        version: 10,
        resources: { Child: rec('AWS::CloudFormation::Stack', recordedRow) },
        outputs: {},
        lastModified: 0,
      } as StackState,
      'S~Child': {
        stackName: 'S~Child',
        region: REGION,
        version: 10,
        resources: { Cr: rec('Custom::Probe', CR.Properties) },
        outputs: {},
        lastModified: 0,
      } as StackState,
    });
    // NO_CHANGE parent row: no child engine runs, so no pre-flight either.
    const unchanged = await run({ row: { Properties: {} }, states: states({}) });
    expect([...unchanged.changes.values()].map((c) => c.changeType)).toEqual(['NO_CHANGE']);
    expect(shows(unchanged)).toBe(false);
    // A property UPDATE runs the child's engine and its pre-flight.
    const updated = await run({ row: { Properties: { TimeoutInMinutes: 5 } }, states: states({}) });
    expect([...updated.changes.values()].map((c) => c.changeType)).toEqual(['UPDATE']);
    expect(shows(updated)).toBe(true);
  });
});

describe('the pre-flight preview runs in the stack region scope (go-to-k/cdkd#8796)', () => {
  it('runs every check inside the scope the caller hands it', async () => {
    let inside = false;
    const seen: boolean[] = [];
    const registry = preflightRegistry();
    const validate = registry.validateResourceTypes.bind(registry);
    registry.validateResourceTypes = (...args) => {
      seen.push(inside);
      return validate(...args);
    };
    await computeStackDiff(
      { stackName: 'S', region: REGION, version: 10, resources: {}, outputs: {}, lastModified: 0 } as StackState,
      { Resources: { Q: { Type: 'AWS::SQS::Queue', Properties: {} } } } as CloudFormationTemplate,
      REGION,
      'S',
      { getState: async () => null } as unknown as S3StateBackend,
      new DiffCalculator(),
      {
        preflight: {
          registry,
          inStackRegion: async (run) => {
            inside = true;
            try {
              return await run();
            } finally {
              inside = false;
            }
          },
        },
      }
    );
    expect(seen).toEqual([true]);
  });
});
