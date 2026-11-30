/**
 * go-to-k/cdkd#7376: `LambdaFunctionProvider.create` records a function
 * `CreateFunction` answered `Pending`, so the deploy engine can hold the
 * consumers AWS refuses until it is `Active`; an `Active` answer records
 * nothing.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    ec2: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { LambdaFunctionProvider } from '../../../src/provisioning/providers/lambda-function-provider.js';
import {
  pendingLambdaFunctionsReferencedBy,
  resetPendingLambdaFunctionsForTest,
} from '../../../src/provisioning/lambda-pending-functions.js';

const ARN = 'arn:aws:lambda:us-east-1:123456789012:function:fn';
const PROPS = {
  FunctionName: 'fn',
  Runtime: 'nodejs20.x',
  Handler: 'index.handler',
  Code: { ZipFile: 'exports.handler=async()=>1' },
  Role: 'arn:aws:iam::123456789012:role/exec',
};

describe('LambdaFunctionProvider.create - the Pending note (#7376)', () => {
  beforeEach(() => {
    resetPendingLambdaFunctionsForTest();
  });

  for (const [state, expected] of [
    ['Pending', [ARN]],
    ['Active', []],
  ] as const) {
    it(`CreateFunction answering ${state} ${expected.length ? 'is' : 'is not'} recorded`, async () => {
      mockSend.mockResolvedValue({
        FunctionName: 'fn',
        FunctionArn: ARN,
        State: state,
        LastModified: '2026-11-30T00:00:00.000+0000',
      });
      const provider = new LambdaFunctionProvider();
      await provider.create('Fn', 'AWS::Lambda::Function', PROPS);
      expect(
        pendingLambdaFunctionsReferencedBy('AWS::Lambda::Version', { FunctionName: 'fn' })
      ).toStrictEqual([...expected]);
    });
  }
});
