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
  /** Everything handed to the state backend: state, journal and the rest. */
  const stored: string[] = [];
  const create = vi.fn();
  const update = vi.fn();
  const imported = vi.fn();
  /** AWS answers with what it was last sent. */
  const readCurrentState = vi.fn();

  beforeEach(() => {
    saved = undefined;
    imported.mockResolvedValue(null);
    lines.length = 0;
    stored.length = 0;
    readCurrentState.mockImplementation(() =>
      Promise.resolve(update.mock.calls.at(-1)?.[3] ?? create.mock.calls.at(-1)?.[2])
    );
    create.mockResolvedValue({ physicalId: 'fn', attributes: {} });
    update.mockResolvedValue({ physicalId: 'fn', wasReplaced: false, attributes: {} });
  });

  async function deploy(template: CloudFormationTemplate, options: Bag = {}): Promise<void> {
    const provider = { create, update, delete: vi.fn(), getAttribute: vi.fn(), import: imported, readCurrentState, disableOuterRetry: true };
    await new DeployEngine(
      recording({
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
        stackInstanceIdForFirstWrite: async () => '0b6d3c1e-6f0a-4c55-9a51-2f3f6f6f9604',
        warmConnections: async () => {},
      }) as never,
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
      { dryRun: false, captureObservedState: false, noRollback: true, ...options } as never,
      'us-east-1',
      { updateForStack: async () => {}, lookup: async () => null, loadCount: 1, patchEntry: async () => {} } as never
    ).deploy('number-map-9604', template);
  }
  const recording = <T extends object>(backend: T): T =>
    new Proxy(backend, {
      get: (target, key) => {
        const member = Reflect.get(target, key) as unknown;
        if (typeof member !== 'function') return member;
        return (...args: unknown[]) => {
          stored.push(JSON.stringify(args) ?? '');
          return (member as (...a: unknown[]) => unknown)(...args);
        };
      },
    });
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
    expect(saved!.resources['Param']).toMatchObject({
      properties: { Value: '***' },
      attributes: { Value: '***' },
    });
  });

  // The number's text beside the given one. Log lines keep the floor for texts under four characters.
  const GIVEN: ReadonlyArray<readonly [given: string, number: string]> = [
    ['42', '42'],
    ['4711', '4711'],
    ['0042', '42'],
    ['0123456', '123456'],
    ['000000027', '27'],
    ['91.50', '91.5'],
    ['1.50', '1.5'],
    ['1e3', '1000'],
  ];
  const LOG_FLOOR = 4;
  /** A clock value or a hash can hold any digits. */
  const readable = (text: string): string =>
    text.replace(/:\d{13}\b|sha256:[0-9a-f]+/g, '');
  const refuse = (bag: unknown): Promise<never> =>
    Promise.reject(new Error(`refused <${String(variables(bag)['PIN'])}>`));
  const shows = (texts: readonly string[], [given, number]: readonly [string, string]): string[] =>
    [given, number]
      .filter((spelling) => spelling.length >= LOG_FLOOR)
      .flatMap((spelling) => texts.map(readable).filter((text) => text.includes(spelling)));

  it.each(GIVEN)('sends NoEcho %s as given; no error, line, journal or state shows it', async (...pin) => {
    create.mockImplementation((_l: string, _t: string, bag: unknown) => refuse(bag));
    await deploy(templateOf(pin[0], '8.25')).catch((error: unknown) => lines.push(String(error)));
    expect(variables(create.mock.calls[0]![2])['PIN']).toBe(pin[0]);
    expect(lines.some((line) => line.includes('refused <'))).toBe(true);

    create.mockReset().mockResolvedValue({ physicalId: 'fn', attributes: {} });
    await deploy(templateOf(pin[0], '8.25'));
    update.mockImplementation((_l: string, _p: string, _t: string, bag: unknown) => refuse(bag));
    await deploy(templateOf(pin[0], '9.25'), { noRollback: false }).catch((error: unknown) =>
      lines.push(String(error))
    );
    expect(variables(update.mock.calls[0]![3])['PIN']).toBe(pin[0]);
    expect(variables(saved!.resources['Fn']!.properties)['PIN']).not.toBe(pin[0]);
    expect(shows([...lines, ...stored], pin)).toEqual([]);
  });

  it("sends a public Number's text where another NoEcho value is part of it", async () => {
    const template = templateOf('123456', '1.70');
    template.Parameters!['Password'] = { Type: 'String', NoEcho: true, Default: '7' };
    await deploy(template);
    expect(variables(create.mock.calls[0]![2])).toMatchObject({ LEVEL: '1.70', DB: '7' });
    await deploy(template);
    expect(update).not.toHaveBeenCalled();
  });

  const ref = { Ref: 'N' };
  /** Each place where cdkd writes a Number parameter as text, or reads one as a mapping's key. */
  const TEXT_PLACES: ReadonlyArray<
    readonly [place: string, type: string, properties: Bag, sent: (text: string) => Bag]
  > = [
    ['a string property', 'AWS::SSM::Parameter', { Value: ref }, (t) => ({ Value: t })],
    [
      'a branch of Fn::If',
      'AWS::SSM::Parameter',
      { Value: { 'Fn::If': ['On', ref, 'x'] } },
      (t) => ({ Value: t }),
    ],
    ['Fn::Sub', 'AWS::SSM::Parameter', { Value: { 'Fn::Sub': 'v${N}' } }, (t) => ({ Value: `v${t}` })],
    [
      'Fn::Join',
      'AWS::SSM::Parameter',
      { Value: { 'Fn::Join': ['-', ['v', ref]] } },
      (t) => ({ Value: `v-${t}` }),
    ],
    [
      "a mapping's key",
      'AWS::SSM::Parameter',
      { Value: { 'Fn::FindInMap': ['M', ref, 'K'] } },
      (t) => ({ Value: `key ${t}` }),
    ],
    [
      'the substitutions of a state machine',
      'AWS::StepFunctions::StateMachine',
      { DefinitionString: '"${a}"', DefinitionSubstitutions: { a: ref, n: 7, f: true } },
      (t) => ({ DefinitionString: '"${a}"', DefinitionSubstitutions: { a: t, n: '7', f: 'true' } }),
    ],
    [
      'a custom resource, whose literals its provider writes as text',
      'Custom::Thing',
      { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h', A: ref, B: [{ C: ref }], L: 7 },
      (t) => ({
        ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h',
        A: t,
        B: [{ C: t }],
        L: 7,
      }),
    ],
    [
      'a parameter group',
      'AWS::RDS::DBParameterGroup',
      { Parameters: { max_connections: ref, port: 300 } },
      (t) => ({ Parameters: { max_connections: t, port: '300' } }),
    ],
    [
      'a text inside an API body, whose numbers stay numbers',
      'AWS::ApiGateway::RestApi',
      { Body: { title: { 'Fn::Sub': 'v${N}' }, count: ref } },
      (t) => ({ Body: { title: `v${t}`, count: Number(t) } }),
    ],
    [
      "a nested stack's parameters",
      'AWS::CloudFormation::Stack',
      { Parameters: { P: ref } },
      (t) => ({ Parameters: { P: t } }),
    ],
  ];

  it.each(TEXT_PLACES.flatMap((row) => ['1.50', '0120'].map((text) => [...row, text] as const)))(
    'writes into %s (%s) the text a Number was given',
    async (_place, type, properties, sent, text) => {
      const template = {
        Parameters: { N: { Type: 'Number', Default: text } },
        Conditions: { On: { 'Fn::Equals': ['a', 'a'] } },
        Mappings: { M: { '1.50': { K: 'key 1.50' }, '0120': { K: 'key 0120' } } },
        Resources: { R: { Type: type, Properties: properties } },
      } as unknown as CloudFormationTemplate;
      await deploy(template);
      expect(create.mock.calls[0]![2]).toEqual(sent(text));
      readCurrentState.mockResolvedValue(undefined);
      lines.length = 0;
      await deploy(template);
      expect(lines.filter((line) => line.includes('No changes detected'))).toHaveLength(1);
      expect(update).not.toHaveBeenCalled();
      expect(create).toHaveBeenCalledTimes(1);
    }
  );

  it('hands a custom resource the number of a NoEcho one, which its Delete resolves again', async () => {
    const template = {
      Parameters: { N: { Type: 'Number', NoEcho: true, Default: '0123456' } },
      Resources: {
        R: {
          Type: 'Custom::Thing',
          Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h', A: ref },
        },
      },
    } as unknown as CloudFormationTemplate;
    await deploy(template);
    expect(create.mock.calls[0]![2]).toMatchObject({ A: 123456 });
    expect(saved!.resources['R']!.properties).toMatchObject({ A: '***' });
    await deploy(template);
    expect(update).not.toHaveBeenCalled();
  });

  it('records a count beside a NoEcho id that is the same digit', async () => {
    create.mockResolvedValue({ physicalId: 'b', attributes: { Users: 2 } });
    await deploy({
      Parameters: { Id: { Type: 'String', NoEcho: true, Default: '2' } },
      Resources: {
        Broker: {
          Type: 'AWS::AmazonMQ::Broker',
          Properties: { BrokerName: 'b', Users: [{ Username: 'u', Password: { Ref: 'Id' } }] },
        },
      },
    } as unknown as CloudFormationTemplate);
    expect(saved!.resources['Broker']!.attributes).toEqual({ Users: 2 });
    expect(JSON.stringify(saved!.resources['Broker']!.properties)).toContain('"Password":"***"');
  });

  it.each([
    ['its update returns', true],
    ['a later read returns', false],
  ])('hides a changed NoEcho number a consumer takes from an attribute %s', async (_what, returned) => {
    const templateWith = (pin: string): CloudFormationTemplate =>
      ({
        Parameters: { Pin: { Type: 'Number', NoEcho: true, Default: pin } },
        Resources: {
          Param: {
            Type: 'AWS::SSM::Parameter',
            Properties: { Name: '/app/p', Type: 'String', Value: { Ref: 'Pin' } },
          },
          Fn: {
            Type: TYPE,
            Properties: {
              FunctionName: 'fn',
              Environment: { Variables: { ECHO: { 'Fn::GetAtt': ['Param', 'Value'] } } },
            },
          },
        },
      }) as unknown as CloudFormationTemplate;
    const echo = (bag: Bag): Bag => ('Value' in bag ? { Value: Number(bag['Value']) } : {});
    create.mockImplementation((id: string, _t: string, bag: Bag) =>
      Promise.resolve({ physicalId: id, attributes: echo(bag) })
    );
    update.mockImplementation((_l: string, id: string, _t: string, bag: Bag) =>
      Promise.resolve({ physicalId: id, wasReplaced: false, ...(returned && { attributes: echo(bag) }) })
    );
    if (!returned) {
      imported.mockResolvedValue({ physicalId: 'Param', attributes: { Value: 123456 } });
    }
    readCurrentState.mockResolvedValue(undefined);
    await deploy(templateWith('0654321'));
    await deploy(templateWith('0123456'));
    const sent = update.mock.calls.find((call) => call[2] === TYPE)![3];
    expect(variables(sent)).toEqual({ ECHO: '123456' });
    expect(shows([...lines, ...stored], ['0123456', '123456'])).toEqual([]);
    expect(shows([...lines, ...stored], ['0654321', '654321'])).toEqual([]);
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
