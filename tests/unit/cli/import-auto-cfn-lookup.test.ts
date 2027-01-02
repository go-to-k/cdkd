import { describe, it, expect, vi } from 'vite-plus/test';

const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: warnSpy, error: vi.fn() }),
  }),
}));

import {
  tryGetCloudFormationResourceMap,
  isStackNotFoundError,
} from '../../../src/cli/commands/retire-cfn-stack.js';
import {
  PASTE_PAYLOADS,
  expectNoCommandBesideDisplay,
  spansThatRun,
  withPasteDir,
} from '../utils/paste-harness.js';

function stackNotFound(stackName: string): Error {
  const err = new Error(`Stack with id ${stackName} does not exist`) as Error & { name: string };
  err.name = 'ValidationError';
  return err;
}

function fakeClient(impl: () => Promise<unknown>) {
  return { send: vi.fn(impl) } as never;
}

describe('isStackNotFoundError', () => {
  it('recognizes the CloudFormation not-found shape', () => {
    expect(isStackNotFoundError(stackNotFound('MyStack'))).toBe(true);
  });

  it.each([
    ['a different ValidationError', 'ValidationError', '1 validation error detected: bad name'],
    ['a throttle', 'ThrottlingException', 'Rate exceeded'],
    ['an authz failure', 'AccessDenied', 'not authorized to perform'],
  ])('does not swallow %s', (_label, name, message) => {
    const err = new Error(message) as Error & { name: string };
    err.name = name;
    expect(isStackNotFoundError(err)).toBe(false);
  });

  it('tolerates non-error inputs', () => {
    expect(isStackNotFoundError(undefined)).toBe(false);
    expect(isStackNotFoundError('nope')).toBe(false);
  });
});

describe('tryGetCloudFormationResourceMap', () => {
  it('returns the logicalId -> physicalId map', async () => {
    const client = fakeClient(async () => ({
      StackResources: [
        { LogicalResourceId: 'Policy', PhysicalResourceId: 'arn:aws:iam::1:policy/P' },
        { LogicalResourceId: 'Bucket', PhysicalResourceId: 'my-bucket' },
      ],
    }));

    const map = await tryGetCloudFormationResourceMap('MyStack', client);
    expect(map).toEqual({
      resources: new Map([
        ['Policy', 'arn:aws:iam::1:policy/P'],
        ['Bucket', 'my-bucket'],
      ]),
    });
  });

  it('returns null when the stack does not exist', async () => {
    const client = fakeClient(async () => {
      throw stackNotFound('MyStack');
    });

    expect(await tryGetCloudFormationResourceMap('MyStack', client)).toBeNull();
  });

  it.each([
    ['throttling', 'ThrottlingException', 'Rate exceeded'],
    ['authz', 'AccessDeniedException', 'not authorized to perform'],
  ])('falls through with a WARN on %s instead of aborting', async (_label, name, message) => {
    warnSpy.mockReset();
    const err = new Error(message) as Error & { name: string };
    err.name = name;
    const client = fakeClient(async () => {
      throw err;
    });

    expect(await tryGetCloudFormationResourceMap('MyStack', client)).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]![0]).toContain(message);
    expect(warnSpy.mock.calls[0]![0]).toContain('cloudformation:DescribeStackResources');
  });

  it('puts the --resource remedy on a line of its own, with quoted holes (go-to-k/cdkd#4226)', async () => {
    const denied = new Error('not authorized to perform') as Error & { name: string };
    denied.name = 'AccessDeniedException';
    const client = fakeClient(async () => {
      throw denied;
    });
    warnSpy.mockReset();
    await tryGetCloudFormationResourceMap('MyStack', client);
    const plain = String(warnSpy.mock.calls[0]![0]);
    expect(plain.split('\n')).toEqual([
      "Could not read CloudFormation stack 'MyStack' to resolve physical IDs (not authorized to perform).",
      expect.stringMatching(/ or pass --auto with --resource '<LogicalId>'='<physicalId>' for those resources\.$/),
    ]);
    for (const { value } of PASTE_PAYLOADS) {
      warnSpy.mockReset();
      await tryGetCloudFormationResourceMap(value, client);
      const warning = String(warnSpy.mock.calls[0]![0]);
      expect(warning.split('\n')[0], value).toContain(
        'Could not read a CloudFormation stack whose name is not a plain identifier to resolve'
      );
      withPasteDir((dir) => {
        expectNoCommandBesideDisplay(warning, value);
        expect(spansThatRun(warning, dir), `${value}: ${warning}`).toEqual([]);
      });
      const echoing = new Error(
        `User is not authorized to perform: cloudformation:DescribeStackResources on resource: arn:aws:cloudformation:us-east-1:123456789012:stack/${value}/*`
      ) as Error & { name: string };
      echoing.name = 'AccessDeniedException';
      warnSpy.mockReset();
      await tryGetCloudFormationResourceMap(
        value,
        fakeClient(async () => {
          throw echoing;
        })
      );
      const echoed = String(warnSpy.mock.calls[0]![0]);
      expect(echoed.split('\n')[0], value).toContain(`stack/${value}/*`);
      expectNoCommandBesideDisplay(echoed, value);
    }
  }, 120_000);

  it('does NOT warn when the stack simply does not exist', async () => {
    warnSpy.mockReset();
    const client = fakeClient(async () => {
      throw stackNotFound('MyStack');
    });

    expect(await tryGetCloudFormationResourceMap('MyStack', client)).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('skips rows missing either id', async () => {
    const client = fakeClient(async () => ({
      StackResources: [
        { LogicalResourceId: 'Good', PhysicalResourceId: 'p-1' },
        { LogicalResourceId: 'NoPhysical' },
        { PhysicalResourceId: 'no-logical' },
      ],
    }));

    expect(await tryGetCloudFormationResourceMap('MyStack', client)).toEqual({
      resources: new Map([['Good', 'p-1']]),
    });
  });

  it("carries the stack's own StackId from its rows (go-to-k/cdkd#7478)", async () => {
    const arn = 'arn:aws:cloudformation:us-east-1:1:stack/MyStack/uuid';
    const client = fakeClient(async () => ({
      StackResources: [{ StackId: arn, LogicalResourceId: 'Cr', PhysicalResourceId: 'cr-1' }],
    }));
    expect(await tryGetCloudFormationResourceMap('MyStack', client)).toEqual({
      resources: new Map([['Cr', 'cr-1']]),
      stackId: arn,
    });
  });

  it('returns an empty map for a stack with no resources', async () => {
    const client = fakeClient(async () => ({}));
    expect(await tryGetCloudFormationResourceMap('MyStack', client)).toEqual({ resources: new Map() });
  });
});
