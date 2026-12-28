import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { UpdateRouteCommand } from '@aws-sdk/client-apigatewayv2';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-apigatewayv2', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  ApiGatewayV2Client: vi.fn(() => ({
    send: mockSend,
    config: { region: () => Promise.resolve('us-east-1') },
  })),
}));

import { ApiGatewayV2Provider } from '../../../src/provisioning/providers/apigatewayv2-provider.js';

const TYPE = 'AWS::ApiGatewayV2::Route';
type Bag = Record<string, unknown>;

const BASE: Bag = {
  ApiId: 'api1',
  RouteKey: 'GET /x',
  Target: 'integrations/i1',
  AuthorizationType: 'JWT',
  AuthorizerId: 'auth-a',
  AuthorizationScopes: ['s1'],
  OperationName: 'op',
};
const NEXT: Bag = {
  RouteKey: 'GET /y',
  Target: 'integrations/i2',
  AuthorizationType: 'CUSTOM',
  AuthorizerId: 'auth-b',
  AuthorizationScopes: ['s2'],
  OperationName: 'op2',
};

/** Every non-empty subset of the changeable members. */
const SUBSETS = Array.from({ length: 2 ** Object.keys(NEXT).length - 1 }, (_, i) =>
  Object.keys(NEXT).filter((_, bit) => ((i + 1) >> bit) & 1)
);

async function sent(next: Bag, previous: Bag, context?: Bag): Promise<Bag> {
  await new ApiGatewayV2Provider().update('R', 'route1', TYPE, next, previous, context);
  const calls = mockSend.mock.calls.map(([c]) => c).filter((c) => c instanceof UpdateRouteCommand);
  expect(calls).toHaveLength(1);
  return { ...(calls[0] as UpdateRouteCommand).input };
}

describe('UpdateRoute never carries AuthorizerId without AuthorizationType (#9629)', () => {
  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockResolvedValue({});
  });

  it.each([
    ['deploy', undefined],
    ['drift --revert', { desiredFromAwsReadback: true }],
    ['rollback replay', { replayingState: true }],
  ])('for every set of changed members, on a %s', async (_route, context) => {
    for (const subset of SUBSETS) {
      mockSend.mockClear();
      const next = { ...BASE, ...Object.fromEntries(subset.map((k) => [k, NEXT[k]])) };
      const input = await sent(next, BASE, context);
      for (const key of subset) expect(input[key], subset.join()).toEqual(NEXT[key]);
      expect(input['AuthorizationType'], subset.join()).toBe(
        subset.includes('AuthorizerId') || subset.includes('AuthorizationType')
          ? next['AuthorizationType']
          : undefined
      );
    }
  });

  it('reads the live type when neither the template nor the record has one', async () => {
    const { AuthorizationType: _dropped, ...rest } = BASE;
    mockSend.mockResolvedValue({ AuthorizationType: 'JWT' });
    const input = await sent({ ...rest, AuthorizerId: 'auth-b' }, rest);
    expect(input).toMatchObject({ AuthorizerId: 'auth-b', AuthorizationType: 'JWT' });
  });

  it.each([
    ['live', {}],
    ['recorded', { AuthorizationType: 'NONE' }],
  ])('leaves a %s NONE out, so AWS refuses rather than keeps the route public', async (_l, extra) => {
    const { AuthorizationType: _type, AuthorizerId: _id, ...rest } = BASE;
    mockSend.mockResolvedValue({ AuthorizationType: 'NONE' });
    const input = await sent({ ...rest, AuthorizerId: 'auth-b' }, { ...rest, ...extra });
    expect(input['AuthorizerId']).toBe('auth-b');
    expect(input).not.toHaveProperty('AuthorizationType');
  });

  it('sends the recorded type when the template drops it in the same update', async () => {
    const { AuthorizationType: _dropped, ...rest } = BASE;
    const input = await sent({ ...rest, AuthorizerId: 'auth-b' }, BASE);
    expect(input).toMatchObject({ AuthorizerId: 'auth-b', AuthorizationType: 'JWT' });
  });
});
