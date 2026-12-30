/**
 * go-to-k/cdkd#9752: a producer with no resource change serves its NoEcho-fed outputs to the later
 * stacks of the run, only where the read would be refused. Route x consumer change, both stacks
 * driven through `DeployEngine.deploy` from the records this code writes.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const logLines = vi.hoisted((): string[] => []);
vi.mock('../../../src/utils/logger.js', () => {
  const push = (...args: unknown[]): void => void logLines.push(args.map(String).join(' '));
  const fake = {
    setLevel: (): void => {},
    debug: push,
    info: push,
    warn: push,
    error: push,
    child: (): unknown => fake,
  };
  return { getLogger: () => fake };
});
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { clearRecoverableMaskedOutputs } from '../../../src/deployment/secret-redaction.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

const REGION = 'us-east-1';
const SECRET = 'QZXW-unchanged-producer-9752';
const EXPORT = 'Url9752';

const provider = {
  create: vi.fn((logicalId: string) =>
    Promise.resolve({ physicalId: `${logicalId}-phys`, attributes: {} })
  ),
  update: vi.fn((_logicalId: string, physicalId: string) =>
    Promise.resolve({ physicalId, wasReplaced: false })
  ),
  delete: vi.fn().mockResolvedValue(undefined),
  getAttribute: vi.fn(),
};
const states = new Map<string, StackState>();

function engine(options: { dryRun?: boolean } = {}): DeployEngine {
  return new DeployEngine(
    {
      getState: vi.fn(async (stack: string) => {
        const state = states.get(stack);
        return state === undefined
          ? { state: null, etag: undefined }
          : { state: structuredClone(state), etag: 'e' };
      }),
      listStacks: vi.fn(async () =>
        [...states.keys()].map((stackName) => ({ stackName, region: REGION }))
      ),
      saveState: vi.fn(async (stack: string, _region: string, state: StackState) => {
        states.set(stack, structuredClone(state));
        return 'e';
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(true),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
      popRollbackJournalSegment: vi.fn(),
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    } as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
      listRetiringExports: vi.fn(async () => undefined),
      getLockInfo: async () => null,
      isLockExpired: () => false,
    } as never,
    new DagBuilder(),
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    } as never,
    { dryRun: false, captureObservedState: false, ...options },
    REGION,
    {
      updateForStack: vi.fn().mockResolvedValue(undefined),
      prefetch: vi.fn().mockResolvedValue(undefined),
      lookup: vi.fn().mockResolvedValue(null),
      loadCount: 1,
      patchEntry: vi.fn().mockResolvedValue(undefined),
    } as never
  );
}

const PRODUCER: CloudFormationTemplate = {
  Parameters: { Token: { Type: 'String', NoEcho: true, Default: SECRET } },
  Resources: {
    Plain: { Type: 'AWS::SSM::Parameter', Properties: { Name: '/p', Type: 'String', Value: 'x' } },
  },
  Outputs: {
    Url: {
      Value: { 'Fn::Join': ['', ['https://h?t=', { Ref: 'Token' }]] },
      Export: { Name: EXPORT },
    },
  },
} as unknown as CloudFormationTemplate;

const ROUTES = {
  'Fn::ImportValue': { 'Fn::ImportValue': EXPORT },
  'Fn::GetStackOutput': { 'Fn::GetStackOutput': { StackName: 'P', OutputName: 'Url' } },
};

function consumer(read: unknown, description: string, more = false): CloudFormationTemplate {
  const row = (name: string) => ({
    Type: 'AWS::SSM::Parameter',
    Properties: { Name: name, Type: 'String', Value: read, Description: description },
  });
  return {
    Resources: { Reader: row('/c'), ...(more && { Added: row('/c2') }) },
    Outputs: { Again: { Value: { 'Fn::Join': ['', ['again:', read]] } } },
  } as unknown as CloudFormationTemplate;
}

/** A new process keeps nothing in memory. */
function newRun(): void {
  clearRecoverableMaskedOutputs();
  provider.create.mockClear();
  provider.update.mockClear();
  logLines.length = 0;
}

const sent = (mock: { mock: { calls: unknown[][] } }, at: number): unknown =>
  (mock.mock.calls[0]?.[at] as Record<string, unknown> | undefined)?.['Value'];

describe.each(Object.entries(ROUTES))('%s of an unchanged producer (go-to-k/cdkd#9752)', (_r, read) => {
  beforeEach(async () => {
    states.clear();
    newRun();
    await engine().deploy('P', PRODUCER);
    await engine().deploy('C', consumer(read, 'one'));
    expect(states.get('P')!.outputs['Url']).toBe('***');
    newRun();
  });

  it('serves an edited reader the value', async () => {
    await engine().deploy('P', PRODUCER);
    expect(provider.update).not.toHaveBeenCalled();
    await engine().deploy('C', consumer(read, 'two'));
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(sent(provider.update, 3)).toBe(`https://h?t=${SECRET}`);
    expect(JSON.stringify([...states.values()])).not.toContain(SECRET);
    expect(logLines.filter((line) => line.includes(SECRET))).toEqual([]);
  });

  it('serves an added reader the value', async () => {
    await engine().deploy('P', PRODUCER);
    await engine().deploy('C', consumer(read, 'one', true));
    expect(sent(provider.create, 2)).toBe(`https://h?t=${SECRET}`);
    expect(provider.update).not.toHaveBeenCalled();
  });

  it('sends nothing to an unchanged reader, and saves the same outputs', async () => {
    const before = structuredClone(states.get('C')!.outputs);
    await engine().deploy('P', PRODUCER);
    await engine().deploy('C', consumer(read, 'one'));
    expect(provider.update).not.toHaveBeenCalled();
    expect(states.get('C')!.outputs).toEqual(before);
  });

  it('still refuses an edited reader when the producer is not in the run', async () => {
    await expect(engine().deploy('C', consumer(read, 'two'))).rejects.toThrow(
      /holds only as \*\*\*/
    );
    expect(provider.update).not.toHaveBeenCalled();
  });

  it('a dry run warns instead of refusing', async () => {
    await engine({ dryRun: true }).deploy('P', PRODUCER);
    await engine({ dryRun: true }).deploy('C', consumer(read, 'two'));
    expect(logLines.join('\n')).toContain('unless the same run produces the value again');
    expect(provider.update).not.toHaveBeenCalled();
  });
});
