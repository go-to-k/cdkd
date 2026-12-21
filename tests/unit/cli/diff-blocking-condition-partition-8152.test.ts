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
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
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
  record?: ResourceState;
  orphan?: ResourceState;
  options: ComputeStackDiffOptions;
  needle: string;
}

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
    site: 'previewed',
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
    options: { preflightRegistry: preflightRegistry() },
    needle: 'secure dynamic reference',
  },
];

/** `R` on condition `Gate`, settled (the parameter has a default) or not (unbound). */
function caseOf(source: Source, settled: boolean): { state: StackState; template: CloudFormationTemplate } {
  const template = {
    Parameters: { Flag: { Type: 'String', ...(settled && { Default: 'on' }) } },
    Conditions: { Gate: { 'Fn::Equals': [{ Ref: 'Flag' }, 'on'] } },
    Resources: { R: { ...source.resource, Condition: 'Gate' } },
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
    source.options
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
          (w) => w.startsWith('If condition Gate holds on deploy:') && w.includes(source.needle)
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
  // `let { blocking } = <site>;` and every `...<site>.blocking` spread.
  const sites = new Set([
    ...[...source.matchAll(/let \{ blocking \} = (\w+);/g)].map((m) => m[1]!),
    ...[...source.matchAll(/\.\.\.(\w+)\.blocking\b/g)].map((m) => m[1]!),
  ]);

  it('finds the sources (floor)', () => {
    expect(sites.size).toBeGreaterThanOrEqual(4);
  });

  it('has a row for each, and no other assignment to blocking', () => {
    expect([...sites].sort()).toEqual(SOURCES.map((s) => s.site).sort());
    const assignments = [...source.matchAll(/^\s*(?:let \{ )?blocking\b[^\n]*/gm)].map((m) => m[0].trim());
    for (const line of assignments) {
      expect(line).toMatch(/^(let \{ blocking \} = orphanSplice;|blocking = \[\.\.\.blocking, \.\.\.\w+\.blocking\];|blocking: shownBlocking,)$/);
    }
  });
});

describe('a nested child previews the deploy pre-flight only when it changes (go-to-k/cdkd#8796)', () => {
  const SECRET_CR = {
    Type: 'Custom::Probe',
    Properties: {
      ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:x',
      Secret: '{{resolve:secretsmanager:probe-secret}}',
    },
  } as TemplateResource;

  async function nestedDiff(recorded: Record<string, unknown>) {
    const state = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: REGION,
      stackName: STACK,
      resources: { R: rec('Custom::Probe', recorded) },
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
      { preflightRegistry: preflightRegistry(), nestedChild: true }
    );
  }

  it('skips an unchanged child, which the deploy skips too', async () => {
    const result = await nestedDiff(SECRET_CR.Properties as Record<string, unknown>);
    expect(result.blocking.join('\n')).not.toContain('secure dynamic reference');
  });

  it('refuses a child with a change, which the deploy reaches', async () => {
    const result = await nestedDiff({ ...SECRET_CR.Properties, Other: 'old' });
    expect(result.blocking.join('\n')).toContain('secure dynamic reference');
  });
});
