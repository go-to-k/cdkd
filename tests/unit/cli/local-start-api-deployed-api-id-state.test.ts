/**
 * go-to-k/cdk-local#1086: a Lambda-authorized route carries the deployed API id only when the
 * state records a well-formed one, and `--from-state` / `--from-cfn-stack` load the API's own
 * stack even when its Lambdas live in another stack.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

const stateSource = vi.hoisted(() => ({ createLocalStateProvider: vi.fn() }));
vi.mock('../../../src/cli/commands/local-state-source.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createLocalStateProvider: stateSource.createLocalStateProvider,
}));

import {
  loadStateForRoutedStacks,
  withDeployedApiIds,
  type StackStateBundle,
} from '../../../src/cli/commands/local-start-api/state.js';
import type { RouteWithAuth } from '../../../src/local/authorizer-resolver.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';

const stack = (stackName: string, resources: Record<string, unknown> = {}): StackInfo =>
  ({ stackName, displayName: stackName, region: 'us-east-1', template: { Resources: resources } }) as never;

function lambdaAuthorized(kind: 'lambda-token' | 'lambda-request', apiStackName = 'Api'): RouteWithAuth {
  return {
    route: {
      declaredAt: `${apiStackName}/Route`,
      stackName: 'Fns',
      lambdaLogicalId: 'Handler',
      apiStackName,
      apiLogicalId: 'HttpApi',
    } as never,
    authorizer: {
      kind,
      logicalId: 'Auth',
      lambdaLogicalId: 'AuthFn',
      declaredAt: `${apiStackName}/Route`,
    } as never,
  } as RouteWithAuth;
}

const bundles = (physicalId: unknown): Map<string, StackStateBundle> =>
  new Map([
    [
      'Api',
      {
        state: {
          resources: {
            HttpApi: { physicalId, resourceType: 'AWS::ApiGatewayV2::Api', properties: {} },
          },
        },
      } as never,
    ],
  ]);

const deployedApiId = (entries: RouteWithAuth[]): unknown =>
  (entries[0]!.route as { deployedApiId?: string }).deployedApiId;

describe('withDeployedApiIds', () => {
  it('carries a well-formed API id on TOKEN and REQUEST authorized routes', () => {
    for (const kind of ['lambda-token', 'lambda-request'] as const) {
      expect(deployedApiId(withDeployedApiIds([lambdaAuthorized(kind)], bundles('a1b2c3d4e5')))).toBe(
        'a1b2c3d4e5'
      );
    }
  });

  it('leaves the id unset when the stack has no state entry', () => {
    expect(deployedApiId(withDeployedApiIds([lambdaAuthorized('lambda-token')], new Map()))).toBeUndefined();
  });

  it('leaves the id unset when the API has no record in the state', () => {
    const noRecord = new Map([['Api', { state: { resources: {} } } as never]]);
    expect(deployedApiId(withDeployedApiIds([lambdaAuthorized('lambda-token')], noRecord))).toBeUndefined();
  });

  it.each([
    ['empty', ''],
    ['too short', 'a1b2c3'],
    ['too long', 'a1b2c3d4e5f'],
    ['upper case', 'A1B2C3D4E5'],
    ['a wildcard', 'a1b2c3d4e*'],
    ['an ARN', 'arn:aws:apigateway:us-east-1::/apis/a1b2c3d4e5'],
    ['a path', 'a1b2c3d4e5/prod'],
    ['not a string', 42],
  ])('leaves the id unset for a physicalId that is %s', (_label, physicalId) => {
    expect(deployedApiId(withDeployedApiIds([lambdaAuthorized('lambda-token')], bundles(physicalId)))).toBeUndefined();
  });

  it('does not touch a route whose authorizer is not a Lambda', () => {
    const entry = { ...lambdaAuthorized('lambda-token'), authorizer: { kind: 'iam' } } as never;
    expect(deployedApiId(withDeployedApiIds([entry], bundles('a1b2c3d4e5')))).toBeUndefined();
  });
});

describe('loadStateForRoutedStacks: the API stack of a Lambda-authorized route', () => {
  function provide(loaded: string[]): void {
    stateSource.createLocalStateProvider.mockImplementation(() => ({
      label: '--from-state',
      load: vi.fn(async (name: string) => {
        loaded.push(name);
        return { region: 'us-east-1', resources: {}, outputs: {} };
      }),
      dispose: vi.fn(),
    }));
  }
  const stacks = [
    stack('Api'),
    stack('Fns', {
      Handler: { Type: 'AWS::Lambda::Function', Properties: {} },
      AuthFn: { Type: 'AWS::Lambda::Function', Properties: {} },
    }),
  ];

  it('loads the API stack although its Lambdas live in another stack', async () => {
    const loaded: string[] = [];
    provide(loaded);
    const entry = lambdaAuthorized('lambda-request');
    const out = await loadStateForRoutedStacks(stacks, [entry.route], [entry], {
      fromState: true,
    } as never);
    expect(loaded.sort()).toEqual(['Api', 'Fns']);
    expect(out.has('Api')).toBe(true);
  });

  it('does not load the API stack for a route without a Lambda authorizer', async () => {
    const loaded: string[] = [];
    provide(loaded);
    const entry = { ...lambdaAuthorized('lambda-request'), authorizer: undefined } as RouteWithAuth;
    await loadStateForRoutedStacks(stacks, [entry.route], [entry], { fromState: true } as never);
    expect(loaded).toEqual(['Fns']);
  });

  it('does not read an API stack outside an explicit --from-cfn-stack <name>', async () => {
    const loaded: string[] = [];
    provide(loaded);
    const entry = lambdaAuthorized('lambda-request');
    await loadStateForRoutedStacks(stacks, [entry.route], [entry], {
      fromCfnStack: 'FnsDeployed',
    } as never);
    expect(loaded).toEqual(['Fns']);
  });
});
