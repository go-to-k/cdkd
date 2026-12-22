import { describe, it, expect, vi } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { IntrinsicResolutionRefusalError } from '../../../src/utils/error-handler.js';
import {
  RETRYABLE_ERROR_MESSAGE_PATTERNS,
  isMarkedNonRetryable,
  isRetryableTransientError,
} from '../../../src/deployment/retryable-errors.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  }),
}));

const mkResource = (attributes: Record<string, unknown>): ResourceState => ({
  physicalId: 'Z123456789',
  resourceType: 'AWS::Route53::HostedZone',
  properties: {},
  attributes,
  dependencies: [],
});

const mkContext = (resources: Record<string, ResourceState> = {}): ResolverContext => ({
  resources,
  template: {} as CloudFormationTemplate,
});

const splitError = async (
  resolver: IntrinsicFunctionResolver,
  args: unknown,
  context: ResolverContext
): Promise<Error> => {
  try {
    await resolver.resolve({ 'Fn::Split': args }, context);
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected Fn::Split to throw, but it resolved');
};

describe('Fn::Split over an already-list value (issue #1874)', () => {
  it('refuses a resolved ARRAY with a message naming the situation and the remedy', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const arrayError = await splitError(resolver, [',', ['a', 'b', 'c']], mkContext());
    expect(arrayError.message).toContain('is ALREADY a list');
    expect(arrayError.message).toContain('an array of 3 items');
    expect(arrayError.message).toContain('Remove the Fn::Split');
    expect(arrayError.message).toContain('CloudFormation rejects');
  });

  it('singularizes the item count for a one-element array', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const error = await splitError(resolver, [',', ['only']], mkContext());
    expect(error.message).toContain('an array of 1 item)');
    expect(error.message).not.toContain('1 items');
  });

  it('refuses the real-world shape from the issue, naming the source Fn::GetAtt', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const context = mkContext({
      Zone: mkResource({
        NameServers: [
          'ns-1.awsdns-00.com',
          'ns-2.awsdns-01.net',
          'ns-3.awsdns-02.org',
          'ns-4.awsdns-03.co.uk',
        ],
      }),
    });

    const error = await splitError(
      resolver,
      [',', { 'Fn::GetAtt': ['Zone', 'NameServers'] }],
      context
    );

    expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect(error.message).toContain('is ALREADY a list');
    expect(error.message).toContain('an array of 4 items');
    expect(error.message).toContain('(from Fn::GetAtt [Zone, NameServers])');
    expect(error.message).toContain('the workaround is no longer needed');
  });

  it('names the source for the dotted `Fn::GetAtt` string spelling too', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const context = mkContext({ Zone: mkResource({ NameServers: ['ns-1', 'ns-2'] }) });

    const error = await splitError(resolver, [',', { 'Fn::GetAtt': 'Zone.NameServers' }], context);
    expect(error.message).toContain('(from Fn::GetAtt [Zone, NameServers])');
  });

  it('renders a dotted ATTRIBUTE whole (splits on the FIRST dot only)', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const dotted = mkContext({ Child: mkResource({ 'Outputs.Key': ['a', 'b'] }) });

    const viaString = await splitError(
      resolver,
      [',', { 'Fn::GetAtt': 'Child.Outputs.Key' }],
      dotted
    );
    expect(viaString).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect(viaString.message).toContain('(from Fn::GetAtt [Child, Outputs.Key])');
    expect(viaString.message).not.toContain('[Child, Outputs, Key]');

    const rendered = await splitError(
      resolver,
      [',', { 'Fn::GetAtt': ['Child', 'Outputs.Key'] }],
      dotted
    );
    expect(rendered.message).toContain('(from Fn::GetAtt [Child, Outputs.Key])');
    expect(rendered.message).not.toContain('[Child, Outputs, Key]');
  });

  it('refuses a `Ref` to a CommaDelimitedList parameter, naming the PARAMETER', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const template = {
      Parameters: { MyListParam: { Type: 'CommaDelimitedList' } },
    } as unknown as CloudFormationTemplate;
    const context: ResolverContext = {
      resources: {},
      template,
      parameters: await resolver.resolveParameters(template, { MyListParam: 'a,b,c' }),
    };
    expect(context.parameters?.['MyListParam']).toEqual(['a', 'b', 'c']);

    const error = await splitError(resolver, [',', { Ref: 'MyListParam' }], context);

    expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect(error.message).toContain('(from Ref MyListParam)');
    expect(error.message).toContain('an array of 3 items');
    expect(error.message).toContain('A list-typed parameter');
    expect(error.message).toContain('any List<...> type');
    expect(error.message).toContain('CommaDelimitedList');
    expect(error.message).not.toContain('A CommaDelimitedList / List<Number> parameter');
    expect(error.message).not.toContain('Fn::GetAtt');
    expect(error.message).not.toContain('the workaround is no longer needed');
    expect(error.message).not.toContain('NameServers');
  });

  it('renders a non-string `Fn::GetAtt` argument by NAME, never as [object Object]', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const context = mkContext({ Zone: mkResource({ NameServers: ['ns-1', 'ns-2'] }) });

    const error = await splitError(
      resolver,
      [',', { 'Fn::GetAtt': ['Zone', { 'Fn::Sub': 'NameServers' }] }],
      context
    );

    expect(error.message).not.toContain('[object Object]');
    expect(error.message).toContain('(from Fn::GetAtt [Zone, <Fn::Sub>])');
    expect(error.message).toContain('Zone');
  });

  it('names no source for shapes that are not a single intrinsic key', async () => {
    const resolver = new IntrinsicFunctionResolver();

    const plainKey = await splitError(resolver, [',', { NotAnIntrinsic: 'x' }], mkContext());
    expect(plainKey.message).toContain('must be a string, got object');
    expect(plainKey.message).not.toContain('(from ');

    // Needs an intrinsic key plus a second key, so it is not also caught by the non-intrinsic-key
    // arm.
    const twoKeys = await splitError(
      resolver,
      [',', { 'Fn::Split': [',', 'a,b'], Extra: 'y' }],
      mkContext()
    );
    expect(twoKeys.message).toContain('is ALREADY a list');
    expect(twoKeys.message).not.toContain('(from ');
  });

  it('renders a bare intrinsic key for a source it has no specific shape for', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const context: ResolverContext = {
      resources: {},
      template: {} as CloudFormationTemplate,
      conditions: { UseList: true },
    };

    const error = await splitError(
      resolver,
      [',', { 'Fn::If': ['UseList', ['a', 'b'], 'x'] }],
      context
    );
    expect(error.message).toContain('(from Fn::If)');
    expect(error.message).toContain('Several intrinsics already return a list');
    expect(error.message).not.toContain('the workaround is no longer needed');
    expect(error.message).not.toContain('NameServers');
  });

  it('gives a literal value the NEUTRAL remedy, with no source clause', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const error = await splitError(resolver, [',', ['a', 'b']], mkContext());
    expect(error.message).toContain('Fn::Split: the value to split is ALREADY a list');
    expect(error.message).not.toContain('(from ');
    expect(error.message).toContain('Several intrinsics already return a list');
    expect(error.message).not.toContain('the workaround is no longer needed');
    expect(error.message).not.toContain('NameServers');
  });

  it('keeps a distinct refusal for a non-array non-string, never claiming "already a list"', async () => {
    const resolver = new IntrinsicFunctionResolver();

    const numberError = await splitError(resolver, [',', 42], mkContext());
    expect(numberError).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect(numberError.message).toContain('must be a string, got number');
    expect(numberError.message).not.toContain('ALREADY a list');

    const objectError = await splitError(resolver, [',', { Some: 'record' }], mkContext());
    expect(objectError.message).toContain('must be a string, got object');
    expect(objectError.message).not.toContain('ALREADY a list');

    const nullError = await splitError(resolver, [',', null], mkContext());
    expect(nullError.message).toContain('must be a string, got null');
    expect(nullError.message).not.toContain('ALREADY a list');
  });

  it('still splits an ordinary string, including a list-valued attribute joined first', async () => {
    const resolver = new IntrinsicFunctionResolver();
    expect(await resolver.resolve({ 'Fn::Split': [',', 'a,b,c'] }, mkContext())).toEqual([
      'a',
      'b',
      'c',
    ]);
    expect(await resolver.resolve({ 'Fn::Split': ['|', 'single'] }, mkContext())).toEqual([
      'single',
    ]);

    const context = mkContext({ Zone: mkResource({ NameServers: ['ns-1', 'ns-2'] }) });
    expect(
      await resolver.resolve(
        { 'Fn::Split': [',', { 'Fn::Join': [',', { 'Fn::GetAtt': ['Zone', 'NameServers'] }] }] },
        context
      )
    ).toEqual(['ns-1', 'ns-2']);
  });

  it('throws IntrinsicResolutionRefusalError (a deliberate refusal), not a bare Error', async () => {
    const resolver = new IntrinsicFunctionResolver();
    for (const value of [['a'], 42, null, { Some: 'record' }]) {
      const error = await splitError(resolver, [',', value], mkContext());
      expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
      expect((error as IntrinsicResolutionRefusalError).code).toBe('INTRINSIC_RESOLUTION_REFUSAL');
    }
  });

  it('is marked non-retryable, so the refusal cannot burn the retry schedule', async () => {
    const resolver = new IntrinsicFunctionResolver();
    for (const value of [['a', 'b'], 42, null, { Some: 'record' }]) {
      const error = await splitError(resolver, [',', value], mkContext());
      expect(isMarkedNonRetryable(error)).toBe(true);
      expect(isRetryableTransientError(error, error.message)).toBe(false);
    }
  });

  it('stays non-retryable when the logical id itself contains a retryable pattern', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const logicalId = 'MyDependencyViolationHandler';
    const context = mkContext({ [logicalId]: mkResource({ NameServers: ['ns-1', 'ns-2'] }) });

    const error = await splitError(
      resolver,
      [',', { 'Fn::GetAtt': [logicalId, 'NameServers'] }],
      context
    );

    expect(error.message).toContain('DependencyViolation');
    expect(RETRYABLE_ERROR_MESSAGE_PATTERNS).toContain('DependencyViolation');
    expect(isRetryableTransientError(error, error.message)).toBe(false);
  });

  it('PROPAGATES out of an `Fn::Sub` 2-arg variable map (not laundered)', async () => {
    const resolver = new IntrinsicFunctionResolver();
    let thrown: Error | undefined;
    try {
      await resolver.resolve(
        { 'Fn::Sub': ['x-${v}', { v: { 'Fn::Split': [',', ['a', 'b']] } }] },
        mkContext()
      );
    } catch (error) {
      thrown = error as Error;
    }

    expect(thrown).toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect(thrown?.message).toContain('is ALREADY a list');
    expect(isMarkedNonRetryable(thrown)).toBe(true);
  });

  it('IS laundered inside a `Conditions` entry (the corrected comment, pinned)', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const template = {
      Conditions: {
        Refuses: { 'Fn::Equals': [{ 'Fn::Split': [',', ['a', 'b']] }, 'x'] },
        Plain: { 'Fn::Equals': ['x', 'x'] },
      },
    } as unknown as CloudFormationTemplate;

    const conditions = await resolver.evaluateConditions({ resources: {}, template });

    expect(conditions['Refuses']).toBe(false);
    expect(conditions['Plain']).toBe(true);
  });

  it('carries no retryable message pattern on its own, either', async () => {
    const resolver = new IntrinsicFunctionResolver();
    const messages = [
      (await splitError(resolver, [',', ['a', 'b']], mkContext())).message,
      (await splitError(resolver, [',', 42], mkContext())).message,
    ];
    for (const message of messages) {
      const matched = RETRYABLE_ERROR_MESSAGE_PATTERNS.filter((p) => message.includes(p));
      expect(matched).toEqual([]);
    }
  });
});
