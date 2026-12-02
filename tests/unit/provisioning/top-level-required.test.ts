/**
 * Pre-flight top-level `required` check (issue #7571).
 *
 * The behaviors every case below varies:
 *
 * - A resource missing a required top-level property is refused, an absent
 *   `Properties` block included.
 * - `{ Ref: AWS::NoValue }`, and an `Fn::If` whose branch selected by this
 *   deploy's condition values is one, count as ABSENT (CloudFormation measured
 *   the same); every other value, any other intrinsic and an `Fn::If` on an
 *   unknown condition are PRESENT.
 * - Only types CloudFormation was measured to enforce are checked at all.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  CFN_ENFORCED_TOP_LEVEL_TYPES,
  buildTopLevelRequiredMessage,
  findTopLevelRequiredViolation,
} from '../../../src/provisioning/top-level-required.js';
import { TOP_LEVEL_REQUIRED } from '../../../src/provisioning/top-level-required.generated.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';

const URL = 'AWS::Lambda::Url';
const FN = { 'Fn::GetAtt': ['Fn', 'Arn'] };
const NO_VALUE = { Ref: 'AWS::NoValue' };

function missing(
  resourceType: string,
  properties: unknown,
  conditions?: Record<string, boolean>
): readonly string[] | undefined {
  return findTopLevelRequiredViolation(resourceType, properties, conditions)?.missing;
}

describe('findTopLevelRequiredViolation against the shipped table', () => {
  it('refuses a Lambda URL without AuthType (the #7571 public-URL case)', () => {
    expect(missing(URL, { TargetFunctionArn: FN })).toEqual(['AuthType']);
  });

  it('refuses an InstanceProfile without Roles (the #7571 credential-loss case)', () => {
    expect(missing('AWS::IAM::InstanceProfile', { Path: '/' })).toEqual(['Roles']);
  });

  it('names every missing property, sorted, and treats an absent Properties block as empty', () => {
    expect(missing(URL, {})).toEqual(['AuthType', 'TargetFunctionArn']);
    expect(missing(URL, undefined)).toEqual(['AuthType', 'TargetFunctionArn']);
    expect(missing(URL, null)).toEqual(['AuthType', 'TargetFunctionArn']);
  });

  it('accepts every declared value, falsy literals and intrinsics included', () => {
    for (const value of ['AWS_IAM', '', null, 0, false, { Ref: 'AuthParam' }, { 'Fn::Sub': 'x' }]) {
      expect(missing(URL, { TargetFunctionArn: FN, AuthType: value })).toBeUndefined();
    }
  });

  it('counts { Ref: AWS::NoValue } as absent', () => {
    expect(missing(URL, { TargetFunctionArn: FN, AuthType: NO_VALUE })).toEqual(['AuthType']);
  });

  it('decides an Fn::If by the selected branch: NoValue there is absent, a value is present', () => {
    const authType = { 'Fn::If': ['UseIam', 'AWS_IAM', NO_VALUE] };
    expect(missing(URL, { TargetFunctionArn: FN, AuthType: authType }, { UseIam: false })).toEqual([
      'AuthType',
    ]);
    expect(
      missing(URL, { TargetFunctionArn: FN, AuthType: authType }, { UseIam: true })
    ).toBeUndefined();
  });

  it('walks nested Fn::If branches', () => {
    const authType = { 'Fn::If': ['A', 'NONE', { 'Fn::If': ['B', NO_VALUE, 'AWS_IAM'] }] };
    const props = { TargetFunctionArn: FN, AuthType: authType };
    expect(missing(URL, props, { A: false, B: true })).toEqual(['AuthType']);
    expect(missing(URL, props, { A: false, B: false })).toBeUndefined();
    expect(missing(URL, props, { A: true, B: true })).toBeUndefined();
  });

  it('treats an Fn::If on a condition with no value (or a malformed Fn::If) as present', () => {
    const props = (authType: unknown) => ({ TargetFunctionArn: FN, AuthType: authType });
    expect(missing(URL, props({ 'Fn::If': ['Gone', 'x', NO_VALUE] }), {})).toBeUndefined();
    expect(missing(URL, props({ 'Fn::If': ['Gone', 'x', NO_VALUE] }), undefined)).toBeUndefined();
    expect(missing(URL, props({ 'Fn::If': ['C', NO_VALUE] }), { C: true })).toBeUndefined();
    expect(missing(URL, props({ 'Fn::If': [{ Ref: 'C' }, NO_VALUE, NO_VALUE] }), {})).toBeUndefined();
  });

  it('reads own condition names only: an inherited name is not a condition value', () => {
    const props = { TargetFunctionArn: FN, AuthType: { 'Fn::If': ['toString', NO_VALUE, 'x'] } };
    expect(missing(URL, props, {})).toBeUndefined();
  });

  it('reads own keys only: an inherited property name is not "declared"', () => {
    const bag = Object.create({ AuthType: 'AWS_IAM' }) as Record<string, unknown>;
    bag['TargetFunctionArn'] = FN;
    expect(missing(URL, bag)).toEqual(['AuthType']);
  });

  it('skips a Properties block that is itself an intrinsic, or not an object', () => {
    expect(missing(URL, { 'Fn::If': ['C', {}, {}] }, { C: true })).toBeUndefined();
    expect(missing(URL, ['AuthType'])).toBeUndefined();
    expect(missing(URL, 'x')).toBeUndefined();
  });

  it('never counts a name property cdkd generates (#5095) as missing', () => {
    // Schema-required and CloudFormation-enforced, but cdkd names the resource.
    expect(CFN_ENFORCED_TOP_LEVEL_TYPES.has('AWS::CodeCommit::Repository')).toBe(true);
    expect(missing('AWS::CodeCommit::Repository', { RepositoryDescription: 'd' })).toBeUndefined();
    expect(missing('AWS::IAM::Policy', { PolicyDocument: {} })).toBeUndefined();
    expect(missing('AWS::IAM::Policy', {})).toEqual(['PolicyDocument']);
  });

  it('does not check a type CloudFormation was measured NOT to enforce, nor an unknown type', () => {
    // Accepted by a CREATE change set with `Properties: {}` (us-east-1).
    expect(CFN_ENFORCED_TOP_LEVEL_TYPES.has('AWS::EC2::SecurityGroup')).toBe(false);
    expect(TOP_LEVEL_REQUIRED.has('AWS::EC2::SecurityGroup')).toBe(true);
    expect(missing('AWS::EC2::SecurityGroup', {})).toBeUndefined();
    expect(missing('Custom::Thing', {})).toBeUndefined();
    // Enforced by CloudFormation, exempted because fixtures deploy without five members.
    expect(CFN_ENFORCED_TOP_LEVEL_TYPES.has('AWS::Lambda::MicrovmImage')).toBe(false);
    expect(missing('AWS::CloudFormation::CustomResource', {})).toBeUndefined();
  });

  it('has a table entry for every enforced type (a rename or removal would silently disable it)', () => {
    const unlisted = [...CFN_ENFORCED_TOP_LEVEL_TYPES].filter((t) => !TOP_LEVEL_REQUIRED.has(t));
    expect(unlisted).toEqual([]);
    expect(CFN_ENFORCED_TOP_LEVEL_TYPES.size).toBeGreaterThanOrEqual(70);
  });
});

describe('findTopLevelRequiredViolation with an explicit list', () => {
  it('returns nothing for an empty list', () => {
    expect(findTopLevelRequiredViolation('AWS::X::Y', {}, undefined, [])).toBeUndefined();
  });
});

describe('buildTopLevelRequiredMessage', () => {
  it('names the resource, type and missing properties', () => {
    expect(buildTopLevelRequiredMessage('Url', { resourceType: URL, missing: ['AuthType'] })).toBe(
      '  - Url (AWS::Lambda::Url): missing required property AuthType'
    );
    expect(
      buildTopLevelRequiredMessage('Url', { resourceType: URL, missing: ['A', 'B'] })
    ).toContain('missing required properties A, B');
  });
});

describe('ProviderRegistry wiring', () => {
  function makeRegistry(): ProviderRegistry {
    const registry = new ProviderRegistry();
    (registry as unknown as { logger: Record<string, unknown> }).logger = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    };
    return registry;
  }

  const url = (logicalId: string, properties: Record<string, unknown> | undefined) => ({
    logicalId,
    resourceType: URL,
    properties,
  });

  it('validateResourceProperties refuses, aggregating every offending resource into ONE error', () => {
    let message = '';
    try {
      makeRegistry().validateResourceProperties([
        url('UrlA', { TargetFunctionArn: FN }),
        url('UrlB', { TargetFunctionArn: FN, AuthType: { 'Fn::If': ['Iam', 'AWS_IAM', NO_VALUE] } }),
        url('UrlOk', { TargetFunctionArn: FN, AuthType: 'AWS_IAM' }),
      ], { Iam: false });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('UrlA (AWS::Lambda::Url): missing required property AuthType');
    expect(message).toContain('UrlB (AWS::Lambda::Url): missing required property AuthType');
    expect(message).not.toContain('UrlOk');
    expect(message).toContain('CloudFormation refuses the same template');
  });

  it('threads the condition values: the same template passes when the branch selects a value', () => {
    expect(() =>
      makeRegistry().validateResourceProperties(
        [url('Url', { TargetFunctionArn: FN, AuthType: { 'Fn::If': ['Iam', 'AWS_IAM', NO_VALUE] } })],
        { Iam: true }
      )
    ).not.toThrow();
  });
});

describe('deploy-flow threading', () => {
  it('validateAndBuildGraph hands this deploy\'s condition values to the property check', async () => {
    const { validateAndBuildGraph } = await import(
      '../../../src/deployment/deploy-engine/deploy-flow/validate.js'
    );
    const registry = new ProviderRegistry();
    (registry as unknown as { logger: Record<string, unknown> }).logger = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    };
    vi.spyOn(registry, 'validateResourceTypes').mockImplementation(() => undefined);
    const engine = {
      providerRegistry: registry,
      logger: { debug: vi.fn() },
      dagBuilder: { buildGraph: vi.fn(), getExecutionLevels: vi.fn(() => []) },
      noEchoRun: { noEchoConditions: undefined as Record<string, boolean> | undefined },
    };
    const effectiveTemplate = {
      Resources: {
        Url: {
          Type: URL,
          Properties: {
            TargetFunctionArn: FN,
            AuthType: { 'Fn::If': ['Iam', 'AWS_IAM', NO_VALUE] },
          },
        },
      },
    };
    const run = (conditions: Record<string, boolean>) => {
      engine.noEchoRun.noEchoConditions = conditions;
      return validateAndBuildGraph(engine as never, {
        currentState: { resources: {} } as never,
        effectiveTemplate: effectiveTemplate as never,
      });
    };
    expect(() => run({ Iam: false })).toThrow(/Url \(AWS::Lambda::Url\): missing required property AuthType/);
    expect(() => run({ Iam: true })).not.toThrow();
  });
});
