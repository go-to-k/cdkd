import { execFileSync } from 'node:child_process';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// Every live schema read answers "no properties": a key the template declares
// is then undeclared on both sides, and no test reaches AWS.
const describeType = vi.hoisted(() => vi.fn());
vi.mock('../../../src/provisioning/describe-type.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/describe-type.js')>()),
  describeTypeWithThrottleRetry: describeType,
}));

import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { registerAllProviders } from '../../../src/provisioning/register-providers.js';
import * as providerClasses from '../../../src/provisioning/provider-classes.js';
import {
  TEMPLATE_PREFLIGHT_STEPS,
  type TemplatePreflightCheckId,
} from '../../../src/deployment/deploy-engine/deploy-flow/template-preflight.js';
import {
  PREFLIGHT_DIFF_VERDICTS,
  previewTemplatePreflightRefusals,
} from '../../../src/cli/commands/diff-recursive/preflight-refusals.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import type { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { validateAndBuildGraph } from '../../../src/deployment/deploy-engine/deploy-flow/validate.js';

/**
 * go-to-k/cdkd#8796: `cdkd diff` exits 3 when "`cdkd deploy` would stop before
 * it changes anything", yet it previewed two of the deploy's template
 * pre-flight checks. Both now read one list. For every check that refuses,
 * a template violating it alone must stop the deploy's pre-flight AND be
 * reported by the diff (blocking, or a warning naming the deploy-only flag
 * that lifts it).
 */

/** A resource violating exactly the named check, or why it needs none. */
const VIOLATIONS: Readonly<
  Record<
    TemplatePreflightCheckId,
    { resourceType: string; properties: Record<string, unknown> } | 'no-refusal-to-preview'
  >
> = {
  'resource-types': { resourceType: 'Vendor::Unknown::Thing', properties: {} },
  'undeclared-properties': {
    resourceType: 'AWS::ApiGateway::Account',
    properties: { CloudWatchRoleArn: 'arn:aws:iam::123456789012:role/r', Bogus: 'x' },
  },
  'cfn-ignored-properties': 'no-refusal-to-preview',
  'property-shape': { resourceType: 'AWS::SQS::Queue', properties: { Tags: { Key: 'k' } } },
  'mutually-exclusive': {
    resourceType: 'AWS::EC2::Route',
    properties: {
      RouteTableId: 'rtb-1',
      GatewayId: 'igw-1',
      DestinationCidrBlock: '10.0.0.0/8',
      DestinationIpv6CidrBlock: '::/0',
    },
  },
  'top-level-required': {
    resourceType: 'AWS::Lambda::Permission',
    properties: { Action: 'lambda:InvokeFunction', Principal: 's3.amazonaws.com' },
  },
  'nested-required': {
    resourceType: 'AWS::Lambda::Function',
    properties: {
      Role: 'arn:aws:iam::123456789012:role/r',
      Code: { ZipFile: 'x' },
      DeadLetterConfig: {},
      Environment: { Variables: {} },
      ImageConfig: {},
      FileSystemConfigs: [{}],
    },
  },
  'required-alternatives': {
    resourceType: 'AWS::EC2::Instance',
    properties: {
      LaunchTemplate: { LaunchTemplateId: 'lt-1', LaunchTemplateName: 'n', Version: '1' },
    },
  },
  'custom-resource-secure-references': {
    resourceType: 'Custom::Probe',
    properties: {
      ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:x',
      Secret: '{{resolve:secretsmanager:probe-secret}}',
    },
  },
  // Previewed by `findUnroutableDropRefusals` (#3028), with its own fixtures.
  'sdk-unwired': 'no-refusal-to-preview',
  'scalar-types': {
    resourceType: 'AWS::CloudWatch::Alarm',
    properties: {
      ComparisonOperator: 'GreaterThanThreshold',
      EvaluationPeriods: 'abc',
      Threshold: 1,
    },
  },
};

function registry(): ProviderRegistry {
  const r = new ProviderRegistry();
  registerAllProviders(r, providerClasses);
  return r;
}

/** The deploy's own pre-flight phase (`validateAndBuildGraph`), over a fresh stack. */
async function deployRefusal(template: CloudFormationTemplate): Promise<string | undefined> {
  const engine = {
    providerRegistry: registry(),
    options: {},
    noEchoRun: { noEchoConditions: undefined },
    logger: { debug: () => undefined, warn: () => undefined, info: () => undefined },
    dagBuilder: { buildGraph: () => ({}), getExecutionLevels: () => [] },
  } as unknown as DeployEngine;
  try {
    await validateAndBuildGraph(engine, {
      currentState: { resources: {} } as unknown as StackState,
      effectiveTemplate: template,
    });
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

/** The refusal of the one check named `id`, run alone. */
async function ownCheckRefuses(
  id: TemplatePreflightCheckId,
  template: CloudFormationTemplate
): Promise<string | undefined> {
  const reg = registry();
  const input = { registry: reg, conditions: undefined, allowedUnsupportedProperties: new Set<string>() };
  const resources = Object.entries(template.Resources ?? {}).map(([logicalId, r]) => ({
    logicalId,
    resourceType: r.Type,
    properties: r.Properties,
  }));
  for (const step of TEMPLATE_PREFLIGHT_STEPS) {
    const runs: Array<[string, () => unknown]> =
      'parts' in step
        ? step.parts.map((part) => [part.id, () => part.run(reg, resources, undefined)])
        : [[step.id, () => step.run(resources, input)]];
    for (const [checkId, run] of runs) {
      if (checkId !== id) continue;
      try {
        await run();
        return undefined;
      } catch (error) {
        return (error as Error).message;
      }
    }
  }
  throw new Error(`no check ${id}`);
}

const identity = (text: string): string => text;

describe('cdkd diff previews every refusal of the deploy template pre-flight (#8796)', () => {
  beforeEach(() => {
    describeType.mockResolvedValue({ Schema: '{"properties":{}}' });
  });

  it('gives each refusing check a verdict a violating template proves', () => {
    for (const [id, verdict] of Object.entries(PREFLIGHT_DIFF_VERDICTS)) {
      const fixture = VIOLATIONS[id as TemplatePreflightCheckId];
      const previewedHere = verdict.kind === 'blocking' || verdict.kind === 'lifted-by-flag';
      expect({ id, hasFixture: fixture !== 'no-refusal-to-preview' }).toEqual({
        id,
        hasFixture: previewedHere,
      });
    }
  });

  for (const [id, fixture] of Object.entries(VIOLATIONS)) {
    if (fixture === 'no-refusal-to-preview') continue;
    it(`${id}: the deploy refuses, and the diff reports it`, async () => {
      const template: CloudFormationTemplate = {
        Resources: { Bad: { Type: fixture.resourceType, Properties: fixture.properties } },
      };
      const refusal = await deployRefusal(template);
      expect(refusal).toBeDefined();
      // The fixture violates ITS check, not an earlier one.
      expect(await ownCheckRefuses(id as TemplatePreflightCheckId, template)).toBe(refusal);
      const preview = await previewTemplatePreflightRefusals(
        template,
        {},
        registry(),
        undefined,
        identity
      );
      const verdict = PREFLIGHT_DIFF_VERDICTS[id as TemplatePreflightCheckId];
      const reported = [...preview.blocking, ...preview.warnings].join('\n');
      // The deploy's own refusal, as one line, on the side its verdict names:
      // each `lifted-by-flag` fixture here is one the flag would lift.
      expect(reported).toContain(refusal!.replace(/\s*\n\s*/g, ' ').trim());
      expect({
        blocking: preview.blocking.length > 0,
        warning: preview.warnings.length > 0,
      }).toEqual({ blocking: verdict.kind === 'blocking', warning: verdict.kind !== 'blocking' });
      // `cdkd validate` judges a deploy without flags, so every refusal blocks.
      const flagless = await previewTemplatePreflightRefusals(
        template,
        {},
        registry(),
        undefined,
        identity,
        undefined,
        true
      );
      expect(flagless.warnings).toEqual([]);
      expect(flagless.blocking.join('\n')).toContain(refusal!.replace(/\s*\n\s*/g, ' ').trim());
    });
  }

  it('reports nothing for a template every check accepts', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        Queue: { Type: 'AWS::SQS::Queue', Properties: { VisibilityTimeout: 30 } },
        Meta: { Type: 'AWS::CDK::Metadata', Properties: { Analytics: 'x' } },
      },
    };
    describeType.mockResolvedValue({ Schema: '{"properties":{"VisibilityTimeout":{}}}' });
    expect(await deployRefusal({ Resources: { Queue: template.Resources!['Queue']! } })).toBe(
      undefined
    );
    expect(
      await previewTemplatePreflightRefusals(template, {}, registry(), undefined, identity)
    ).toEqual({ blocking: [], warnings: [] });
  });

  it('keeps a refusal of a row whose condition the diff could not settle a warning', async () => {
    const template: CloudFormationTemplate = {
      Conditions: { Maybe: { 'Fn::Equals': [{ Ref: 'P' }, 'x'] } },
      Resources: {
        Bad: {
          Type: 'Custom::Probe',
          Condition: 'Maybe',
          Properties: {
            ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:x',
            Secret: '{{resolve:secretsmanager:probe-secret}}',
          },
        },
      },
    };
    const preview = await previewTemplatePreflightRefusals(
      template,
      {},
      registry(),
      undefined,
      identity,
      { stackName: 'S', template, conditions: undefined, stillUnknown: ['Maybe'] }
    );
    expect(preview.blocking).toEqual([]);
    expect(preview.warnings).toEqual([
      expect.stringMatching(/^If condition Maybe holds on deploy: .*secure dynamic reference/),
    ]);
  });

  it('blocks what no deploy flag lifts: a type Cloud Control refuses outright', async () => {
    const preview = await previewTemplatePreflightRefusals(
      { Resources: { P: { Type: 'AWS::LakeFormation::Permissions', Properties: {} } } },
      {},
      new ProviderRegistry(),
      undefined,
      identity
    );
    expect(preview.blocking).toEqual([expect.stringContaining('AWS::LakeFormation::Permissions')]);
    expect(preview.warnings).toEqual([]);
  });

  it('warns only when some value of an unsettled Fn::If condition lets the check accept the row', async () => {
    const unsettled = (template: CloudFormationTemplate) =>
      previewTemplatePreflightRefusals(template, {}, registry(), undefined, identity, {
        stackName: 'S',
        template,
        conditions: undefined,
        stillUnknown: ['Maybe'],
      });
    // The secure-reference check reads no condition: the deploy refuses the
    // row whichever way `Maybe` goes, so the diff blocks.
    const blind = await unsettled({
      Resources: {
        Cr: {
          Type: 'Custom::Probe',
          Properties: {
            ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:x',
            Secret: { 'Fn::If': ['Maybe', '{{resolve:secretsmanager:s}}', { Ref: 'AWS::NoValue' }] },
          },
        },
      },
    });
    expect(blind.blocking).toHaveLength(1);
    expect(blind.warnings).toEqual([]);
    // The undeclared-property check reads it: under one value the key is
    // gone, so the diff only warns, naming the condition.
    const template: CloudFormationTemplate = {
      Resources: {
        A: {
          Type: 'AWS::ApiGateway::Account',
          Properties: {
            CloudWatchRoleArn: 'arn:aws:iam::123456789012:role/r',
            Bogus: { 'Fn::If': ['Maybe', 'x', { Ref: 'AWS::NoValue' }] },
          },
        },
      },
    };
    const open = await unsettled(template);
    expect(open.blocking).toEqual([]);
    expect(open.warnings).toEqual([expect.stringMatching(/^Depending on condition Maybe, /)]);
  });

  it('blocks a refusal no condition touches, however many unsettled conditions the row names', async () => {
    const names = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7'];
    const template: CloudFormationTemplate = {
      Resources: {
        Cr: {
          Type: 'Custom::Probe',
          Properties: {
            ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:x',
            Secret: '{{resolve:secretsmanager:s}}',
            ...Object.fromEntries(names.map((n) => [n, { 'Fn::If': [n, 'a', 'b'] }])),
          },
        },
      },
    };
    const preview = await previewTemplatePreflightRefusals(template, {}, registry(), undefined, identity, {
      stackName: 'S',
      template,
      conditions: undefined,
      stillUnknown: names,
    });
    expect(preview.blocking).toHaveLength(1);
    expect(preview.warnings).toEqual([]);
  });

  it('lifts only a key --prefer-sdk-route can spell: a lowercase one blocks', async () => {
    const account = (key: string): CloudFormationTemplate => ({
      Resources: {
        A: {
          Type: 'AWS::ApiGateway::Account',
          Properties: { CloudWatchRoleArn: 'arn:aws:iam::123456789012:role/r', [key]: 'x' },
        },
      },
    });
    const spelled = await previewTemplatePreflightRefusals(account('Bogus'), {}, registry(), undefined, identity);
    expect(spelled.warnings).toHaveLength(1);
    const unspellable = await previewTemplatePreflightRefusals(account('bogus'), {}, registry(), undefined, identity);
    expect(unspellable.blocking).toHaveLength(1);
    expect(unspellable.warnings).toEqual([]);
  });

  it('warns when only a mixed assignment of many unsettled conditions drops every refused key', async () => {
    const names = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7'];
    const template: CloudFormationTemplate = {
      Resources: {
        A: {
          Type: 'AWS::ApiGateway::Account',
          Properties: {
            // A key choosing between two values under C2 sets no polarity for it.
            CloudWatchRoleArn: {
              'Fn::If': ['C2', 'arn:aws:iam::123456789012:role/a', 'arn:aws:iam::123456789012:role/b'],
            },
            // Lowercase: no flag lifts them. Odd ones drop under true, even under false.
            ...Object.fromEntries(
              names.map((n, i) => [
                `bogus${i}`,
                { 'Fn::If': i % 2 === 0 ? [n, 'x', { Ref: 'AWS::NoValue' }] : [n, { Ref: 'AWS::NoValue' }, 'x'] },
              ])
            ),
          },
        },
      },
    };
    const preview = await previewTemplatePreflightRefusals(template, {}, registry(), undefined, identity, {
      stackName: 'S',
      template,
      conditions: undefined,
      stillUnknown: names,
    });
    expect(preview.blocking).toEqual([]);
    expect(preview.warnings).toEqual([expect.stringMatching(/^Depending on condition C\d, /)]);
  });

  it('reads each type once, however many times a refusing row is re-checked', async () => {
    describeType.mockClear();
    const template: CloudFormationTemplate = {
      Resources: Object.fromEntries(
        ['A', 'B'].map((id) => [
          id,
          {
            Type: 'AWS::ApiGateway::Account',
            Properties: {
              CloudWatchRoleArn: 'arn:aws:iam::123456789012:role/r',
              bogus: { 'Fn::If': ['M1', 'x', 'y'] },
              Bogus: { 'Fn::If': ['M2', 'x', 'y'] },
            },
          },
        ])
      ),
    };
    await previewTemplatePreflightRefusals(template, {}, registry(), undefined, identity, {
      stackName: 'S',
      template,
      conditions: undefined,
      stillUnknown: ['M1', 'M2'],
    });
    expect(describeType.mock.calls.map(([type]) => type)).toEqual(['AWS::ApiGateway::Account']);
  });

  it('reads a check that crashes (no refusal the template earned) as no refusal', async () => {
    const broken = {} as ProviderRegistry;
    const preview = await previewTemplatePreflightRefusals(
      { Resources: { Q: { Type: 'AWS::SQS::Queue', Properties: {} } } },
      {},
      broken,
      undefined,
      identity
    );
    expect(preview).toEqual({ blocking: [], warnings: [] });
  });

  it('masks a value before it folds the line breaks', async () => {
    const secret = 'alpha\nbeta';
    const preview = await previewTemplatePreflightRefusals(
      {
        Resources: {
          A: {
            Type: 'AWS::ApiGateway::Account',
            Properties: { CloudWatchRoleArn: 'arn:aws:iam::123456789012:role/r', [secret]: 'x' },
          },
        },
      },
      {},
      registry(),
      undefined,
      (text) => text.split(secret).join('***')
    );
    const reported = [...preview.blocking, ...preview.warnings].join('\n');
    expect(reported).toContain('***');
    expect(reported).not.toMatch(/alpha|beta/);
  });

  it('never lets a refusal under an unsettled condition hide the same one standing alone', async () => {
    const template: CloudFormationTemplate = {
      Conditions: { Maybe: { 'Fn::Equals': [{ Ref: 'P' }, 'x'] } },
      Resources: {
        First: { Type: 'AWS::LakeFormation::Permissions', Condition: 'Maybe', Properties: {} },
        Second: { Type: 'AWS::LakeFormation::Permissions', Properties: {} },
      },
    };
    const preview = await previewTemplatePreflightRefusals(template, {}, new ProviderRegistry(), undefined, identity, {
      stackName: 'S',
      template,
      conditions: undefined,
      stillUnknown: ['Maybe'],
    });
    expect(preview.blocking).toHaveLength(1);
    expect(preview.warnings).toEqual([expect.stringMatching(/^If condition Maybe holds on deploy: /)]);
  });
});

describe('every caller diffing a template previews the deploy pre-flight (go-to-k/cdkd#8796)', () => {
  // Each call of computeStackDiff / buildDiffTree outside diff-recursive's
  // own plumbing, and the one call there that needs none: a deleted subtree
  // diffs an EMPTY template, which no pre-flight check reads.
  const callers = execFileSync(
    'git',
    ['grep', '-nE', '(computeStackDiff|buildDiffTree)\\(', '--', 'src/'],
    { encoding: 'utf8', timeout: CONTENDED_CASE_TIMEOUT_MS }
  )
    .split('\n')
    .filter((line) => line !== '' && !/export async function|function buildDiffTree/.test(line));

  it('finds the callers (floor)', () => {
    expect(callers.length).toBeGreaterThanOrEqual(5);
  });

  it('passes preflight at each, or is the empty-template deleted-subtree diff', () => {
    const missing: string[] = [];
    for (const line of callers) {
      const [file, lineNo] = line.split(':');
      const text = readFileSync(file!, 'utf8').split('\n');
      // The call's own argument list: up to the line closing it.
      const start = Number(lineNo) - 1;
      let end = start;
      while (end < text.length && !/^\s*\}?\)\)?;?,?$|^\s*\);?$/.test(text[end]!)) end++;
      const call = text.slice(start, end + 1).join('\n');
      if (/EMPTY_TEMPLATE/.test(call)) continue;
      if (!/\bpreflight\b/.test(call)) missing.push(`${file}:${lineNo}`);
    }
    expect(missing).toEqual([]);
  });
});
