/** go-to-k/cdkd#9604: a Number parameter in a Lambda environment variable, through whole deploys. */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

const lines = vi.hoisted((): string[] => []);
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]): void => void lines.push(args.map(String).join(' '));
  const logger: Record<string, unknown> = { debug: log, info: log, warn: log, error: log, setLevel: () => {} };
  logger['child'] = () => logger;
  return { getLogger: () => logger };
});
vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: () => {},
    stop: () => {},
    addTask: () => {},
    removeTask: () => {},
    updateTaskLabel: () => {},
    printAbove: (write: () => void) => write(),
  }),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: () =>
        Promise.reject(
          Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          })
        ),
    },
    sts: { send: () => Promise.resolve({ Account: '123456789012' }) },
  }),
}));

type Bag = Record<string, unknown>;
const TYPE = 'AWS::Lambda::Function';
const PASSWORD = 'hunter2-password';

const templateOf = (pin: string, level = '1.50'): CloudFormationTemplate =>
  ({
    Parameters: {
      Level: { Type: 'Number', Default: level },
      Pin: { Type: 'Number', NoEcho: true, Default: pin },
      Password: { Type: 'String', NoEcho: true, Default: PASSWORD },
    },
    Resources: {
      Fn: {
        Type: TYPE,
        Properties: {
          FunctionName: 'fn',
          Environment: {
            Variables: {
              LEVEL: { Ref: 'Level' },
              PIN: { Ref: 'Pin' },
              DB: { Ref: 'Password' },
              LITERAL: 5,
              FLAG: true,
            },
          },
        },
      },
    },
  }) as unknown as CloudFormationTemplate;

describe('a Number parameter in an environment variable beside NoEcho ones', () => {
  let saved: StackState | undefined;
  const create = vi.fn();
  const update = vi.fn();
  /** AWS answers with what it was last sent. */
  const readCurrentState = vi.fn();

  beforeEach(() => {
    saved = undefined;
    lines.length = 0;
    readCurrentState.mockImplementation(() =>
      Promise.resolve(update.mock.calls.at(-1)?.[3] ?? create.mock.calls.at(-1)?.[2])
    );
    create.mockResolvedValue({ physicalId: 'fn', attributes: {} });
    update.mockResolvedValue({ physicalId: 'fn', wasReplaced: false, attributes: {} });
  });

  async function deploy(template: CloudFormationTemplate): Promise<void> {
    const provider = { create, update, delete: vi.fn(), getAttribute: vi.fn(), readCurrentState, disableOuterRetry: true };
    await new DeployEngine(
      {
        getState: async () => (saved ? { state: structuredClone(saved), etag: 'e' } : null),
        saveState: async (...args: unknown[]) => {
          saved = structuredClone(
            args.find((a) => typeof a === 'object' && a !== null && 'resources' in a)
          ) as StackState;
          return 'e';
        },
        appendRollbackJournalSegment: async () => {},
        popRollbackJournalSegment: async () => {},
        loadRollbackJournal: async () => null,
        deleteRollbackJournal: async () => {},
        purgeRollbackJournalVersions: async () => {},
        rollbackJournalReadAbsent: () => false,
        stackInstanceIdForFirstWrite: async () => undefined,
        warmConnections: async () => {},
      } as never,
      { acquireLockWithRetry: async () => true, releaseLock: async () => {} } as never,
      new DagBuilder(),
      new DiffCalculator(),
      {
        getProvider: () => provider,
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: () => [],
        validateResourceTypes: () => {},
        validateResourceProperties: () => {},
        ccRouteUnavailableReason: () => undefined,
      } as never,
      { dryRun: false, captureObservedState: false, noRollback: true },
      'us-east-1',
      { updateForStack: async () => {}, lookup: async () => null, loadCount: 1, patchEntry: async () => {} } as never
    ).deploy('number-map-9604', template);
  }
  const variables = (bag: unknown): Bag => (bag as { Environment: { Variables: Bag } }).Environment.Variables;

  it.each(['123456', '7', '4711'])('sends every text, hides NoEcho %s, and re-deploys nothing', async (pin) => {
    await deploy(templateOf(pin));
    expect(variables(create.mock.calls[0]![2])).toEqual({
      LEVEL: '1.50',
      PIN: pin,
      DB: PASSWORD,
      LITERAL: '5',
      FLAG: 'true',
    });
    const recorded = variables(saved!.resources['Fn']!.properties);
    expect(recorded).toMatchObject({ LEVEL: '1.50', LITERAL: '5', FLAG: 'true' });
    expect(String(recorded['PIN'])).not.toContain(pin);
    expect(String(recorded['DB'])).not.toContain(PASSWORD);

    await deploy(templateOf(pin));
    expect(create).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();

    await deploy(templateOf(pin, '2.50'));
    expect(update).toHaveBeenCalledTimes(1);
    expect(variables(update.mock.calls[0]![3])).toMatchObject({ LEVEL: '2.50', PIN: pin });
  });

  it('records and prints no NoEcho number whose given text is not its own digits', async () => {
    create.mockImplementation((_l: string, _t: string, bag: unknown) =>
      Promise.reject(new Error(`refused PIN ${String(variables(bag)['PIN'])}`))
    );
    await deploy(templateOf('0123456')).catch(() => undefined);
    expect(create).toHaveBeenCalled();
    expect(lines.some((line) => line.includes('refused PIN'))).toBe(true);
    expect([...lines, JSON.stringify(saved)].filter((text) => text?.includes('123456'))).toEqual([]);
  });

  it.each([4711, '4711'])('hides the attribute that echoes a NoEcho number as %j', async (echo) => {
    create.mockResolvedValue({ physicalId: '/app/p', attributes: { Value: echo } });
    await deploy({
      Parameters: { Pin: { Type: 'Number', NoEcho: true, Default: 4711 } },
      Resources: {
        Param: {
          Type: 'AWS::SSM::Parameter',
          Properties: { Name: '/app/p', Type: 'String', Value: { Ref: 'Pin' } },
        },
      },
    } as unknown as CloudFormationTemplate);
    expect((create.mock.calls[0]![2] as Bag)['Value']).toBe('4711');
    expect(JSON.stringify(saved)).not.toContain('4711');
  });

  it('plans nothing over a record an older cdkd wrote with the literals as numbers and booleans', async () => {
    await deploy(templateOf('123456'));
    const recorded = variables(saved!.resources['Fn']!.properties);
    recorded['LITERAL'] = 5;
    recorded['FLAG'] = true;
    await deploy(templateOf('123456'));
    expect(update).not.toHaveBeenCalled();
  });
});
