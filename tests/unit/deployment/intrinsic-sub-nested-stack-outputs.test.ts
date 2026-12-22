import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { IntrinsicResolutionRefusalError } from '../../../src/utils/error-handler.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { TemplateParser } from '../../../src/analyzer/template-parser.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';

const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    }),
  }),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: {
      send: vi.fn().mockResolvedValue({
        Account: '123456789012',
        Arn: 'arn:aws:iam::123456789012:user/test',
      }),
    },
    ec2: { send: vi.fn() },
  }),
}));

describe('Fn::Sub / Fn::GetAtt over a nested stack Outputs reference (issue #2270)', () => {
  const CHILD_OUTPUT = 'child-output-value-2270';

  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
    warnSpy.mockClear();
  });

  const template: CloudFormationTemplate = {
    Resources: {
      Child: { Type: 'AWS::CloudFormation::Stack', Properties: {} },
      Cluster: { Type: 'AWS::RDS::DBCluster', Properties: {} },
    },
  } as unknown as CloudFormationTemplate;

  const deployed = (): ResolverContext => ({
    template,
    resources: {
      Child: {
        physicalId: 'arn:cdkd-local:us-east-1:123456789012:stack/Parent~Child',
        resourceType: 'AWS::CloudFormation::Stack',
        properties: {},
        attributes: { 'Outputs.Foo': CHILD_OUTPUT },
        dependencies: [],
      },
      Cluster: {
        physicalId: 'my-cluster',
        resourceType: 'AWS::RDS::DBCluster',
        properties: {},
        attributes: { 'Endpoint.Address': 'my-cluster.rds.amazonaws.com' },
        dependencies: [],
      },
    },
  });

  const declaredButNotDeployed = (): ResolverContext => ({ template, resources: {} });

  const declaredWithout = (name: string): ResolverContext => ({
    template: {
      Resources: { [name]: { Type: 'AWS::Example::Widget', Properties: {} } },
    } as unknown as CloudFormationTemplate,
    resources: {},
  });

  it('resolves an Fn::Sub over ${Child.Outputs.Foo} instead of keeping the literal', async () => {
    const result = await resolver.resolve(
      { 'Fn::Sub': 'value=${Child.Outputs.Foo}!' },
      deployed()
    );
    expect(result).toBe(`value=${CHILD_OUTPUT}!`);
    expect(result).not.toContain('${Child.Outputs.Foo}');
  });

  it('resolves the bare Fn::GetAtt STRING spelling of the same reference', async () => {
    const result = await resolver.resolve({ 'Fn::GetAtt': 'Child.Outputs.Foo' }, deployed());
    expect(result).toBe(CHILD_OUTPUT);
  });

  it('the STRING and ARRAY spellings of one reference agree', async () => {
    const context = deployed();
    const asString = await resolver.resolve({ 'Fn::GetAtt': 'Child.Outputs.Foo' }, context);
    const asArray = await resolver.resolve(
      { 'Fn::GetAtt': ['Child', 'Outputs.Foo'] },
      context
    );
    expect(asString).toBe(asArray);
  });

  it('resolves a dotted NON-nested-stack attribute too (Cluster.Endpoint.Address)', async () => {
    const result = await resolver.resolve(
      { 'Fn::Sub': 'host=${Cluster.Endpoint.Address}' },
      deployed()
    );
    expect(result).toBe('host=my-cluster.rds.amazonaws.com');
  });

  it('still rejects the string spellings that name no attribute at all', async () => {
    const context = deployed();
    await expect(resolver.resolve({ 'Fn::GetAtt': 'Child' }, context)).rejects.toThrow(
      'Invalid Fn::GetAtt format: Child'
    );
    await expect(resolver.resolve({ 'Fn::GetAtt': '.Outputs' }, context)).rejects.toThrow(
      'Invalid Fn::GetAtt format: .Outputs'
    );
    await expect(resolver.resolve({ 'Fn::GetAtt': 'Child.' }, context)).rejects.toThrow(
      'Invalid Fn::GetAtt format: Child.'
    );
  });

  it('refuses an Fn::Sub whose ${X.Attr} names a DECLARED resource that fails to resolve', async () => {
    // Message-agnostic on purpose: pinning either message ties this case to how the string form of
    // Fn::GetAtt is split.
    await expect(
      resolver.resolve({ 'Fn::Sub': 'v=${Child.Outputs.Foo}' }, declaredButNotDeployed())
    ).rejects.toThrow();
  });

  it('refuses a BARE ${X} naming a declared resource that is not in state', async () => {
    await expect(
      resolver.resolve({ 'Fn::Sub': 'v=${Child}' }, declaredButNotDeployed())
    ).rejects.toThrow();
  });

  it('a refused placeholder emits NO keep-the-placeholder warning', async () => {
    await expect(
      resolver.resolve({ 'Fn::Sub': 'v=${Child.Outputs.Foo}' }, declaredButNotDeployed())
    ).rejects.toThrow();
    const kept = warnSpy.mock.calls
      .map((call) => String(call[0]))
      .filter((message) => message.includes('keeping placeholder'));
    expect(kept).toEqual([]);
  });

  it('keeps ORDINARY DOTTED TEXT whose head names nothing', async () => {
    const result = await resolver.resolve(
      { 'Fn::Sub': 'echo ${config.value}' },
      declaredButNotDeployed()
    );
    expect(result).toBe('echo ${config.value}');
  });

  it('keeps ORDINARY BARE TEXT whose name is not a declared resource', async () => {
    const result = await resolver.resolve(
      { 'Fn::Sub': 'cd ${some_shell_var}' },
      declaredButNotDeployed()
    );
    expect(result).toBe('cd ${some_shell_var}');
  });

  it('keeps an EMPTY ${} verbatim', async () => {
    const result = await resolver.resolve({ 'Fn::Sub': 'a${}b' }, declaredButNotDeployed());
    expect(result).toBe('a${}b');
  });

  it('leaves the ${!Literal} ESCAPE alone even when it names a declared resource', async () => {
    const result = await resolver.resolve(
      { 'Fn::Sub': '${!Child.Outputs.Foo}' },
      declaredButNotDeployed()
    );
    expect(result).toBe('${Child.Outputs.Foo}');
  });

  it('resolves PSEUDO PARAMETERS unchanged', async () => {
    const context = declaredButNotDeployed();
    context.stackName = 'ParentStack';
    expect(await resolver.resolve({ 'Fn::Sub': 'n=${AWS::StackName}' }, context)).toBe(
      'n=ParentStack'
    );
    const region = await resolver.resolve({ 'Fn::Sub': 'r=${AWS::Region}' }, context);
    expect(region).toMatch(/^r=[a-z]{2}-[a-z]+-\d$/);
  });

  it('resolves a ${Parameter} reference unchanged', async () => {
    const context = declaredButNotDeployed();
    context.parameters = { Stage: 'prod' };
    const result = await resolver.resolve({ 'Fn::Sub': 's=${Stage}' }, context);
    expect(result).toBe('s=prod');
  });

  it('resolves a ${Resource} Ref that IS in state', async () => {
    const result = await resolver.resolve({ 'Fn::Sub': 'c=${Cluster}' }, deployed());
    expect(result).toBe('c=my-cluster');
  });

  it('the 2-arg variable map still wins, short-circuiting the refusal', async () => {
    const result = await resolver.resolve(
      {
        'Fn::Sub': [
          'v=${Child.Outputs.Foo}',
          { 'Child.Outputs.Foo': 'from-the-map' },
        ],
      },
      declaredButNotDeployed()
    );
    expect(result).toBe('v=from-the-map');
  });

  it('the context.resources ARM fires on its own, with an EMPTY template Resources', async () => {
    // Keep template Resources empty: then only the context.resources arm can cause the throw.
    const context: ResolverContext = {
      template: { Resources: {} } as unknown as CloudFormationTemplate,
      resources: deployed().resources,
    };
    await expect(resolver.resolve({ 'Fn::Sub': 'v=${Child.}' }, context)).rejects.toThrow(
      /Invalid Fn::GetAtt format/
    );
  });

  it('the two arms are independent: an unknown head still keeps the placeholder', async () => {
    const context: ResolverContext = {
      template: { Resources: {} } as unknown as CloudFormationTemplate,
      resources: deployed().resources,
    };
    const result = await resolver.resolve({ 'Fn::Sub': 'v=${Nope.Attr}' }, context);
    expect(result).toBe('v=${Nope.Attr}');
  });

  it('MARKS the cdkd-authored escaping errors non-retryable', async () => {
    const notFound = await resolver
      .resolve({ 'Fn::Sub': 'v=${ThrottlingWidget.Arn}' }, declaredWithout('ThrottlingWidget'))
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(notFound).toBeInstanceOf(Error);
    expect((notFound as Error).message).toContain('Throttling');
    expect(isMarkedNonRetryable(notFound as Error)).toBe(true);

    const malformed = await resolver
      .resolve({ 'Fn::Sub': 'v=${SlowDownThing.}' }, declaredWithout('SlowDownThing'))
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect((malformed as Error).message).toContain('SlowDown');
    expect(isMarkedNonRetryable(malformed as Error)).toBe(true);

    const badRef = await resolver
      .resolve({ 'Fn::Sub': 'v=${DependencyViolationThing}' }, declaredWithout('DependencyViolationThing'))
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect((badRef as Error).message).toContain('DependencyViolation');
    expect(isMarkedNonRetryable(badRef as Error)).toBe(true);
  });

  it('REFUSES a nested-stack output the child does not declare', async () => {
    const context = deployed();
    const error = await resolver
      .resolve({ 'Fn::GetAtt': 'Child.Outputs.TypoArn' }, context)
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect((error as Error).message).toContain('declares no output named');
    expect((error as Error).message).toContain('TypoArn');
    expect((error as Error).message).toContain('Foo');
    expect(isMarkedNonRetryable(error as Error)).toBe(true);
  });

  it('does NOT refuse an ABSENT Outputs.-prefixed attribute on a NON-nested-stack resource', async () => {
    // The attribute must be ABSENT: a present key returns before the nested-stack refusal is
    // reached.
    const context: ResolverContext = {
      template: {
        Resources: { Widget: { Type: 'Custom::Thing', Properties: {} } },
      } as unknown as CloudFormationTemplate,
      resources: {
        Widget: {
          physicalId: 'custom-widget-1',
          resourceType: 'Custom::Thing',
          properties: {},
          attributes: { SomethingElse: 'x' },
          dependencies: [],
        },
      },
    };
    await expect(
      resolver.resolve({ 'Fn::GetAtt': 'Widget.Outputs.Foo' }, context)
    ).resolves.toBe('custom-widget-1');
  });

  it('a nested-stack output that DOES exist still resolves (counter-case)', async () => {
    expect(await resolver.resolve({ 'Fn::GetAtt': 'Child.Outputs.Foo' }, deployed())).toBe(
      CHILD_OUTPUT
    );
  });

  it('draws a DAG edge for the Fn::GetAtt STRING spelling', () => {
    const consumer = {
      Type: 'AWS::SSM::Parameter',
      Properties: { Value: { 'Fn::GetAtt': 'Child.Outputs.Foo' } },
    };
    expect([...new TemplateParser().extractDependencies(consumer)]).toEqual(['Child']);

    const graphTemplate = {
      Resources: {
        Child: { Type: 'AWS::CloudFormation::Stack', Properties: {} },
        Consumer: consumer,
      },
    } as unknown as CloudFormationTemplate;
    const graph = new DagBuilder().buildGraph(graphTemplate);
    expect(graph.predecessors('Consumer') ?? []).toContain('Child');
  });

  it('the dag-builder half of item 4 fires too (custom-resource policy edges)', () => {
    const template = {
      Resources: {
        MyRole: { Type: 'AWS::IAM::Role', Properties: {} },
        MyPolicy: {
          Type: 'AWS::IAM::Policy',
          Properties: { Roles: [{ 'Fn::GetAtt': 'MyRole.Arn' }] },
        },
        Fn: {
          Type: 'AWS::Lambda::Function',
          Properties: { Role: { 'Fn::GetAtt': 'MyRole.Arn' } },
        },
        CR: {
          Type: 'Custom::Thing',
          Properties: { ServiceToken: { 'Fn::GetAtt': 'Fn.Arn' } },
        },
      },
    } as unknown as CloudFormationTemplate;
    const graph = new DagBuilder().buildGraph(template);
    expect(graph.hasEdge('MyPolicy', 'CR')).toBe(true);
  });

  it('draws NO edge for a string spelling the resolver would refuse', () => {
    expect([
      ...new TemplateParser().extractDependencies({
        Type: 'AWS::SSM::Parameter',
        Properties: { Value: { 'Fn::GetAtt': 'JustAName' } },
      }),
    ]).toEqual([]);
  });

  it('a BEST-EFFORT caller (diff / scrub) still keeps the placeholder', async () => {
    const context = declaredButNotDeployed();
    context.bestEffort = true;
    const result = await resolver.resolve({ 'Fn::Sub': 'v=${Child.Outputs.Foo}' }, context);
    expect(result).toBe('v=${Child.Outputs.Foo}');
  });
});
