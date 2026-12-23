import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const h = vi.hoisted(() => ({
  order: [] as string[],
  logged: [] as string[],
  investigate: undefined as undefined | ((failures: unknown, options: unknown) => unknown),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const note = (line: unknown): void => {
    h.logged.push(String(line));
  };
  const fns = {
    setLevel: () => undefined,
    debug: () => undefined,
    info: note,
    warn: note,
    error: note,
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);
vi.mock('../../../src/deployment/diagnosis/run.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/diagnosis/run.js')>()),
  investigateFailures: (failures: unknown, options: unknown) => {
    h.order.push('diagnose');
    return h.investigate!(failures, options);
  },
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DEPLOY_DIAGNOSIS_BUDGET_MS } from '../../../src/deployment/deploy-engine/execute/diagnose-failure.js';
import { InterruptedWaitError } from '../../../src/provisioning/interrupt-watch.js';
import type { FailureToDiagnose } from '../../../src/deployment/diagnosis/target.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const FN = 'arn:aws:lambda:us-east-1:123456789012:function:handler';

async function deploy(options: {
  type?: string;
  fail?: Error | undefined;
  noRollback?: boolean;
  parentStackInfo?: unknown;
  inheritedSecrets?: Map<string, string>;
  properties?: Record<string, unknown>;
  recorded?: { physicalId: string; properties: Record<string, unknown> };
}) {
  const events: Record<string, unknown>[] = [];
  const provider = {
    create: vi.fn(async (logicalId: string) => {
      if (logicalId === 'Bad' && options.fail !== undefined) throw options.fail;
      return { physicalId: `phys-${logicalId}`, attributes: {} };
    }),
    update: vi.fn(async () => {
      throw options.fail;
    }),
    delete: vi.fn(async () => {
      h.order.push('rollback');
    }),
    getAttribute: vi.fn(),
    readCurrentState: vi.fn(async () => undefined),
  };
  const engine = new DeployEngine(
    {
      getState: vi.fn(async () =>
        options.recorded === undefined
          ? null
          : {
              etag: 'e',
              state: {
                version: 18,
                stackName: 'MyStack',
                region: 'us-east-1',
                resources: {
                  Good: { physicalId: 'g', resourceType: 'AWS::SQS::Queue', properties: {}, attributes: {}, dependencies: [] },
                  Bad: { ...options.recorded, resourceType: options.type, attributes: {}, dependencies: ['Good'] },
                },
                outputs: {},
                lastModified: 1,
              },
            }
      ),
      saveState: vi.fn(async () => 'etag'),
      readOwnStateWrite: vi.fn(async () => ({ kind: 'own', etag: 'e' })),
      stackRef: (stack: string) => stack,
      stackInstanceIdForFirstWrite: vi.fn(async () => '00000000-0000-4000-8000-000000000000'),
      listStacks: vi.fn(async () => []),
      loadRollbackJournal: vi.fn(async () => null),
      purgeRollbackJournalVersions: vi.fn(async () => undefined),
      rollbackJournalReadAbsent: () => false,
      warmConnections: vi.fn(async () => undefined),
      appendRollbackJournalSegment: vi.fn(async () => {
        h.order.push('journal');
      }),
      popRollbackJournalSegment: vi.fn(async () => 0),
      deleteRollbackJournal: vi.fn(async () => undefined),
      markRollbackJournalSuperseded: vi.fn(async () => undefined),
      reduceRollbackJournalToFailedOperations: vi.fn(async () => 1),
      dropRollbackJournalFailedOperations: vi.fn(async () => 1),
      rewriteRollbackJournalFailedOperations: vi.fn(async () => 1),
      deleteState: vi.fn(async () => undefined),
    } as never,
    { acquireLockWithRetry: vi.fn(async () => true), releaseLock: vi.fn() } as never,
    {
      buildGraph: () => ({}),
      getExecutionLevels: () => [['Good'], ['Bad']],
      getDirectDependencies: (_: unknown, id: string) => (id === 'Bad' ? ['Good'] : []),
    } as never,
    new DiffCalculator(),
    {
      getProvider: () => provider,
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: () => [],
      getCloudControlProvider: vi.fn(),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    {
      dryRun: false,
      noRollback: options.noRollback ?? false,
      eventRecorder: { record: (e: Record<string, unknown>) => events.push(e) },
      ...(options.inheritedSecrets !== undefined && { inheritedSecrets: options.inheritedSecrets }),
      ...(options.parentStackInfo !== undefined && { parentStackInfo: options.parentStackInfo }),
    } as never,
    'us-east-1'
  );
  const thrown = await engine
    .deploy('MyStack', {
      Resources: {
        Good: { Type: 'AWS::SQS::Queue', Properties: {} },
        Bad: {
          Type: options.type ?? 'Custom::Thing',
          Properties: options.properties ?? { ServiceToken: FN },
          DependsOn: ['Good'],
        },
      },
    } as CloudFormationTemplate)
    .then(
      () => undefined,
      (e: unknown) => e as Error
    );
  return { thrown, events, failed: events.find((e) => e['eventType'] === 'RESOURCE_FAILED') };
}

const refused = (): Error => new ProvisioningError('handler said no', 'Custom::Thing', 'Bad');

describe('a failed deploy is diagnosed before its rollback', () => {
  beforeEach(() => {
    vi.stubEnv('AWS_ACCOUNT_ID', '123456789012');
    h.order = [];
    h.logged = [];
    h.investigate = (failures) => ({
      omitted: 0,
      diagnosed: (failures as FailureToDiagnose[]).map((failure) => ({
        failure,
        sections: [{ source: 'Log', lines: ['the real cause'] }],
      })),
      end: 'finished',
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('looks after the journal is written and before anything is rolled back', async () => {
    const { thrown, failed } = await deploy({ fail: refused() });
    expect(thrown).toBeDefined();
    expect((failed?.['error'] as Error).message).toBe('handler said no');
    expect(h.order.slice(0, 3)).toEqual(['journal', 'diagnose', 'rollback']);
    expect(h.logged.join('\n')).toContain('the real cause');
    expect(h.logged.join('\n')).toContain('cdkd diagnose MyStack');
    expect(failed?.['diagnosisTarget']).toEqual({ kind: 'custom-resource', functionArn: FN });
  });

  it('keeps what it printed out of the recorded events and the thrown error', async () => {
    const { thrown, events } = await deploy({ fail: refused() });
    expect(JSON.stringify(events)).not.toContain('the real cause');
    let node: unknown = thrown;
    while (node instanceof Error) {
      expect(node.message).not.toContain('the real cause');
      node = node.cause;
    }
  });

  it('also looks under --no-rollback', async () => {
    await deploy({ fail: refused(), noRollback: true });
    expect(h.order).toEqual(['journal', 'diagnose']);
  });

  it('passes a masker, the region and the time limit', async () => {
    let seen: Record<string, unknown> = {};
    h.investigate = (_, options) => {
      seen = options as Record<string, unknown>;
      return { diagnosed: [], end: 'finished', omitted: 0 };
    };
    await deploy({ fail: refused(), inheritedSecrets: new Map([['s3cretvalue', '{{resolve:x}}']]) });
    expect(seen).toMatchObject({ region: 'us-east-1', budgetMs: DEPLOY_DIAGNOSIS_BUDGET_MS });
    expect((seen['mask'] as (t: string) => string)('a s3cretvalue b')).toBe('a *** b');
  });

  it.each(['handler', 'and'])('records no target holding the secret %s', async (secret) => {
    const { failed } = await deploy({
      fail: refused(),
      inheritedSecrets: new Map([[secret, '{{resolve:x}}']]),
    });
    expect(failed).toBeDefined();
    expect(failed).not.toHaveProperty('diagnosisTarget');
    expect(h.order).not.toContain('diagnose');
  });

  it('names the ECS service a failed create made, from its error', async () => {
    const { failed } = await deploy({
      type: 'AWS::ECS::Service',
      properties: { Cluster: 'c1' },
      fail: new ProvisioningError('not steady', 'AWS::ECS::Service', 'Bad', 'generated-name'),
    });
    expect(failed?.['diagnosisTarget']).toEqual({
      kind: 'ecs-service',
      cluster: 'c1',
      service: 'generated-name',
    });
  });

  it.each([
    ['an update in place', { Cluster: 'c1', DesiredCount: 2 }, 'old'],
    ['a replacement', { Cluster: 'c2', DesiredCount: 1 }, undefined],
  ])('uses the recorded service for %s only as far as it is the one that failed', async (_, properties, service) => {
    const { failed } = await deploy({
      type: 'AWS::ECS::Service',
      recorded: { physicalId: 'old', properties: { Cluster: 'c1', DesiredCount: 1 } },
      properties,
      fail: new Error('not steady'),
    });
    expect(failed).toBeDefined();
    expect((failed?.['diagnosisTarget'] as { service?: string } | undefined)?.service).toBe(service);
  });

  it('looks nothing up when another service holds the name', async () => {
    const { failed } = await deploy({
      type: 'AWS::ECS::Service',
      properties: { Cluster: 'c1', ServiceName: 'taken' },
      fail: new ProvisioningError(
        'Failed: Creation of service was not idempotent.',
        'AWS::ECS::Service',
        'Bad',
        'taken'
      ),
    });
    expect(failed).toBeDefined();
    expect(failed).not.toHaveProperty('diagnosisTarget');
  });

  it('points a nested stack at its root stack', async () => {
    await deploy({
      fail: refused(),
      parentStackInfo: { parentStack: 'Root~Mid', parentLogicalId: 'L', parentRegion: 'us-east-1' },
    });
    expect(h.logged.join('\n')).toMatch(/cdkd diagnose Root(?!~)/);
  });

  it('rolls back and reports the same error when the diagnosis itself throws', async () => {
    const usual = (await deploy({ fail: refused() })).thrown;
    h.order = [];
    h.investigate = () => {
      throw new Error('diagnosis bug');
    };
    const { thrown } = await deploy({ fail: refused() });
    expect(h.order).toContain('rollback');
    expect(thrown?.message).toBe(usual?.message);
    expect(h.logged.join('\n')).not.toContain('diagnosis bug');
  });

  it.each([
    ['a deploy that succeeds', { fail: undefined }],
    ['a failure of a type it does not investigate', { fail: refused(), type: 'AWS::SQS::Queue' }],
    ['a wait the user interrupted', { fail: new InterruptedWaitError('the wait') }],
  ])('does nothing for %s', async (_, options) => {
    await deploy(options);
    expect(h.order).not.toContain('diagnose');
    expect(h.logged.join('\n')).not.toContain('cdkd diagnose');
  });
});
