/**
 * go-to-k/cdkd#9447: a NoEcho value a producer exported in THIS run reaches an in-run consumer
 * through the in-process recovery. Its secrecy must follow the READ's position, not a value scan:
 * a value of 1-3 characters is below every needle floor. Every route (Fn::ImportValue,
 * Fn::GetStackOutput) x every sink (persisted record, re-published output, `--verbose` lines),
 * at lengths 1, 3, 4 and long, driven through `DeployEngine.deploy`.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import {
  clearRecoverableMaskedOutputs,
  recordRecoverableMaskedOutput,
} from '../../../src/deployment/secret-redaction.js';
import {
  ambientCredentialConfig,
  credentialFingerprint,
} from '../../../src/utils/ambient-client-defaults.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';

const logLines = vi.hoisted((): string[] => []);
vi.mock('../../../src/utils/logger.js', () => {
  const push =
    (level: string) =>
    (...args: unknown[]): void =>
      void logLines.push(`${level} ${args.map(String).join(' ')}`);
  const fake = {
    setLevel: (): void => {},
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    child: (): unknown => fake,
  };
  return { getLogger: () => fake };
});

const renderer = {
  start: vi.fn(),
  stop: vi.fn(),
  addTask: vi.fn(),
  removeTask: vi.fn(),
  updateTaskLabel: vi.fn(),
  printAbove: (write: () => void) => write(),
};
vi.mock('../../../src/utils/live-renderer.js', () => ({ getLiveRenderer: () => renderer }));

vi.mock('../../../src/utils/aws-clients.js', async () => {
  const { CREATE_ONLY_PATHS_SNAPSHOT } = await import(
    '../../../src/provisioning/create-only-snapshot.generated.js'
  );
  return {
    getAwsClients: () => ({
      cloudFormation: {
        send: vi.fn((command: { input?: { TypeName?: string } }) =>
          Promise.resolve({
            Schema: JSON.stringify({
              createOnlyProperties: (
                CREATE_ONLY_PATHS_SNAPSHOT.get(command.input?.TypeName ?? '') ?? []
              ).map((path) => `/properties/${path.join('/')}`),
            }),
          })
        ),
      },
      sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    }),
  };
});

vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const REGION = 'us-east-1';
const PRODUCER = 'Producer9447';
const CONSUMER = 'Consumer9447';
const EXPORT = 'Tok9447';
const OUTPUT = 'TokOut9447';

/** Uppercase letters no fixed text of a cdkd line spells in this order. */
const VALUES: readonly (readonly [string, string])[] = [
  ['1 character', 'Q'],
  ['3 characters', 'QZX'],
  ['4 characters', 'QZXW'],
  ['a long value', 'QZXW-in-run-recovered-9447'],
];

function producerState(): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: PRODUCER,
    region: REGION,
    resources: {},
    outputs: { [OUTPUT]: '***', [EXPORT]: '***', PlainOut9447: 'public-value-9447' },
    exportNames: [EXPORT],
    lastModified: 0,
  };
}

const WITH_NUMBER: readonly (readonly [string, string | number])[] = [
  ...VALUES,
  ['a number', 97531],
];

type Route = 'Fn::ImportValue' | 'Fn::GetStackOutput';

function read(route: Route): Record<string, unknown> {
  return route === 'Fn::ImportValue'
    ? { 'Fn::ImportValue': EXPORT }
    : { 'Fn::GetStackOutput': { StackName: PRODUCER, OutputName: OUTPUT } };
}

function consumerTemplate(route: Route, decoy?: string): CloudFormationTemplate {
  return {
    Resources: {
      ...(decoy !== undefined && {
        Decoy: {
          Type: 'AWS::SSM::Parameter',
          Properties: { Name: '/c/decoy', Type: 'String', Value: decoy },
        },
      }),
      Joined: {
        Type: 'AWS::SSM::Parameter',
        Properties: {
          Name: '/c/joined',
          Type: 'String',
          Value: { 'Fn::Join': ['', ['u:', read(route), '@h']] },
        },
      },
      Whole: {
        Type: 'AWS::SSM::Parameter',
        Properties: { Name: '/c/whole', Type: 'String', Value: read(route) },
      },
      Subbed: {
        Type: 'AWS::SSM::Parameter',
        Properties: {
          Name: '/c/sub',
          Type: 'String',
          Value: { 'Fn::Sub': ['s-${V}', { V: read(route) }] },
        },
      },
    },
    Outputs: {
      Again: { Value: read(route), Export: { Name: 'Again9447' } },
    },
  } as CloudFormationTemplate;
}

/** A time may spell the digits of a secret by chance. */
const withoutTimes = (key: string, value: unknown): unknown =>
  key === 'lastModified' || key === 'timestamp' ? undefined : value;

describe('an in-run recovered NoEcho export is masked by the read position (go-to-k/cdkd#9447)', () => {
  let provider: Record<string, ReturnType<typeof vi.fn>>;
  let stateBackend: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    clearCreateOnlyPropertiesCache();
    clearWriteOnlyPropertiesCache();
    clearRecoverableMaskedOutputs();
    logLines.length = 0;
    provider = {
      create: vi.fn((logicalId: string) =>
        Promise.resolve({ physicalId: `${logicalId}-phys`, attributes: {} })
      ),
      update: vi.fn((_l: string, physicalId: string) =>
        Promise.resolve({ physicalId, wasReplaced: false })
      ),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
    };
    stateBackend = {
      getState: vi.fn((stackName: string) =>
        Promise.resolve(
          stackName === PRODUCER
            ? { state: producerState(), etag: 'p' }
            : { state: null, etag: undefined }
        )
      ),
      listStacks: vi.fn().mockResolvedValue([{ stackName: PRODUCER, region: REGION }]),
      saveState: vi.fn().mockResolvedValue('etag-new'),
      appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
    };
  });

  function makeEngine(): DeployEngine {
    return new DeployEngine(
      stateBackend as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        listRetiringExports: vi.fn(async () => undefined),
        releaseLock: vi.fn().mockResolvedValue(undefined),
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
      { dryRun: false, captureObservedState: false },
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

  const sentValue = (logicalId: string): unknown =>
    (
      provider.create.mock.calls.find((call) => call[0] === logicalId)?.[2] as
        | Record<string, unknown>
        | undefined
    )?.['Value'];

  for (const route of ['Fn::ImportValue', 'Fn::GetStackOutput'] as const) {
    for (const [label, plaintext] of VALUES) {
      it(`${route}, ${label}: AWS gets the value, the record, the output and the log lines do not`, async () => {
        const outputKey = route === 'Fn::ImportValue' ? EXPORT : OUTPUT;
        recordRecoverableMaskedOutput(
          credentialFingerprint(ambientCredentialConfig()),
          PRODUCER,
          REGION,
          outputKey,
          plaintext
        );

        await makeEngine().deploy(CONSUMER, consumerTemplate(route, `u:${plaintext}@h`));

        expect(sentValue('Joined'), 'the recovery did not serve the value').toBe(
          `u:${plaintext}@h`
        );
        expect(sentValue('Whole')).toBe(plaintext);
        expect(sentValue('Subbed')).toBe(`s-${plaintext}`);

        const saves = stateBackend.saveState.mock.calls.filter((call) => call[0] === CONSUMER);
        expect(saves.length, 'the consumer was never saved').toBeGreaterThan(0);
        const saved = saves.at(-1)![2] as StackState;
        expect(saved.resources['Joined']!.properties['Value']).toBe('***');
        expect(saved.resources['Joined']!.noEchoLeaves).toEqual([['Value']]);
        expect(saved.resources['Whole']!.properties['Value']).toBe('***');
        expect(saved.resources['Subbed']!.properties['Value']).toBe('***');
        expect(saved.outputs['Again']).toBe('***');
        // A literal spelling the same text is the user's own: no needle below the floor masks it.
        if (plaintext.length < 4) {
          expect(saved.resources['Decoy']!.properties['Value']).toBe(`u:${plaintext}@h`);
        }
        const everySave = JSON.stringify(
          saves.map((call) => {
            const { Decoy: _decoy, ...rest } = (call[2] as StackState).resources;
            return { ...(call[2] as StackState), resources: rest };
          })
        );
        for (const spelling of [`u:${plaintext}@h`, `s-${plaintext}`, `"${plaintext}"`]) {
          expect(everySave, `a saved record holds ${spelling}`).not.toContain(spelling);
        }

        const joinLines = logLines.filter((line) => line.includes('Resolved Fn::Join:'));
        expect(joinLines, 'no Fn::Join line was printed').not.toEqual([]);
        for (const line of joinLines) expect(line).toMatch(/Resolved Fn::Join: (u:)?\*\*\*(@h)?$/);
        const leaked = logLines.filter(
          (line) =>
            line.includes(`u:${plaintext}@h`) ||
            line.includes(`s-${plaintext}`) ||
            new RegExp(`(^|[^A-Z])${plaintext}([^A-Z]|$)`).test(line)
        );
        expect(leaked).toEqual([]);
      });
    }
  }

  it('a recovered NUMBER, which no needle keys, is masked by position too', async () => {
    recordRecoverableMaskedOutput(
      credentialFingerprint(ambientCredentialConfig()),
      PRODUCER,
      REGION,
      EXPORT,
      97531
    );

    await makeEngine().deploy(CONSUMER, consumerTemplate('Fn::ImportValue'));

    expect(sentValue('Joined')).toBe('u:97531@h');
    const saves = stateBackend.saveState.mock.calls.filter((call) => call[0] === CONSUMER);
    const saved = saves.at(-1)![2] as StackState;
    expect(saved.resources['Joined']!.properties['Value']).toBe('***');
    expect(saved.resources['Whole']!.properties['Value']).toBe('***');
    expect(saved.outputs['Again']).toBe('***');
    expect(JSON.stringify(saves, withoutTimes)).not.toContain('97531');
    expect(logLines.filter((line) => line.includes('97531'))).toEqual([]);
  });

  it('a read through a computed name is positioned too, its Fn::Split pieces included', async () => {
    recordRecoverableMaskedOutput(
      credentialFingerprint(ambientCredentialConfig()),
      PRODUCER,
      REGION,
      EXPORT,
      'QZXWV||K'
    );
    const computed = { 'Fn::ImportValue': { 'Fn::Sub': EXPORT } };
    const template = {
      Resources: {
        Computed: {
          Type: 'AWS::SSM::Parameter',
          Properties: {
            Name: '/c/computed',
            Type: 'String',
            Value: { 'Fn::Select': [1, { 'Fn::Split': ['||', computed] }] },
          },
        },
        // A computed read of the OTHER kind, of a public output: never positioned by this one.
        OtherKind: {
          Type: 'AWS::SSM::Parameter',
          Properties: {
            Name: '/c/other',
            Type: 'String',
            Value: {
              'Fn::GetStackOutput': { StackName: { 'Fn::Sub': PRODUCER }, OutputName: 'PlainOut9447' },
            },
          },
        },
      },
    } as CloudFormationTemplate;

    await makeEngine().deploy(CONSUMER, template);

    expect(sentValue('Computed')).toBe('K');
    const saves = stateBackend.saveState.mock.calls.filter((call) => call[0] === CONSUMER);
    const saved = saves.at(-1)![2] as StackState;
    expect(saved.resources['Computed']!.properties['Value']).toBe('***');
    expect(saved.resources['OtherKind']!.properties['Value']).toBe('public-value-9447');
  });

  it('a declared attribute equal to the stack name is positioned', async () => {
    provider.create.mockImplementation((logicalId: string) =>
      Promise.resolve(
        logicalId === 'Cr'
          ? {
              physicalId: 'Cr-phys',
              attributes: { Short: 'QZ' },
              noEchoAttributes: true,
            }
          : { physicalId: `${logicalId}-phys`, attributes: {} }
      )
    );
    const template = {
      Resources: {
        Cr: { Type: 'Custom::Token9447', Properties: { ServiceToken: 'arn:aws:lambda:x' } },
        Named: {
          Type: 'AWS::SSM::Parameter',
          Properties: {
            Name: '/c/named',
            Type: 'String',
            Value: { 'Fn::Join': ['', ['u:', { 'Fn::GetAtt': ['Cr', 'Short'] }, '@h']] },
          },
        },
      },
    } as CloudFormationTemplate;

    await makeEngine().deploy('QZ', template);

    expect(sentValue('Named')).toBe('u:QZ@h');
    const saves = stateBackend.saveState.mock.calls.filter((call) => call[0] === 'QZ');
    const saved = saves.at(-1)![2] as StackState;
    expect(saved.resources['Named']!.properties['Value']).toBe('***');
    expect(logLines.filter((line) => line.includes('u:QZ@h'))).toEqual([]);
  });

  it('each Fn::Split piece of a recovered value is masked by position, at any length', async () => {
    recordRecoverableMaskedOutput(
      credentialFingerprint(ambientCredentialConfig()),
      PRODUCER,
      REGION,
      EXPORT,
      'QZXWV||K'
    );
    const piece = (index: number): unknown => ({
      'Fn::Select': [index, { 'Fn::Split': ['||', { 'Fn::ImportValue': EXPORT }] }],
    });
    const template = {
      Resources: {
        First: {
          Type: 'AWS::SSM::Parameter',
          Properties: {
            Name: '/c/first',
            Type: 'String',
            Value: { 'Fn::Join': ['', ['u:', piece(0), '@h']] },
          },
        },
        Second: {
          Type: 'AWS::SSM::Parameter',
          Properties: { Name: '/c/second', Type: 'String', Value: piece(1) },
        },
      },
    } as CloudFormationTemplate;

    await makeEngine().deploy(CONSUMER, template);

    expect(sentValue('First')).toBe('u:QZXWV@h');
    expect(sentValue('Second')).toBe('K');
    const saves = stateBackend.saveState.mock.calls.filter((call) => call[0] === CONSUMER);
    const saved = saves.at(-1)![2] as StackState;
    expect(saved.resources['First']!.properties['Value']).toBe('***');
    expect(saved.resources['Second']!.properties['Value']).toBe('***');
    expect(JSON.stringify(saves)).not.toContain('QZXWV');
  });

  it('a reader naming the attribute through a Ref, and a resource ECHOING the value, are positioned too', async () => {
    recordRecoverableMaskedOutput(
      credentialFingerprint(ambientCredentialConfig()),
      PRODUCER,
      REGION,
      EXPORT,
      'QZ'
    );
    provider.create.mockImplementation((logicalId: string, _type: string, props: unknown) =>
      Promise.resolve(
        logicalId === 'Cr'
          ? { physicalId: 'Cr-phys', attributes: { Token: 'QX' }, noEchoAttributes: true }
          : logicalId === 'Holder'
            ? {
                physicalId: 'Holder-phys',
                attributes: { Value: (props as Record<string, unknown>)['Value'] },
              }
            : { physicalId: `${logicalId}-phys`, attributes: {} }
      )
    );
    const template = {
      Parameters: { AttrName: { Type: 'String', Default: 'Token' } },
      Resources: {
        Cr: { Type: 'Custom::Token9447', Properties: { ServiceToken: 'arn:aws:lambda:x' } },
        ByRef: {
          Type: 'AWS::SSM::Parameter',
          Properties: {
            Name: '/c/byref',
            Type: 'String',
            Value: { 'Fn::Join': ['', ['r:', { 'Fn::GetAtt': ['Cr', { Ref: 'AttrName' }] }, '@h']] },
          },
        },
        Holder: {
          Type: 'AWS::SSM::Parameter',
          Properties: { Name: '/c/holder', Type: 'String', Value: { 'Fn::ImportValue': EXPORT } },
        },
        EchoReader: {
          Type: 'AWS::SSM::Parameter',
          Properties: {
            Name: '/c/echo',
            Type: 'String',
            Value: { 'Fn::Join': ['', ['e:', { 'Fn::GetAtt': ['Holder', 'Value'] }, '@h']] },
          },
        },
      },
    } as CloudFormationTemplate;

    await makeEngine().deploy(CONSUMER, template);

    expect(sentValue('ByRef')).toBe('r:QX@h');
    expect(sentValue('EchoReader')).toBe('e:QZ@h');
    const saves = stateBackend.saveState.mock.calls.filter((call) => call[0] === CONSUMER);
    const saved = saves.at(-1)![2] as StackState;
    expect(saved.resources['ByRef']!.properties['Value']).toBe('***');
    expect(saved.resources['EchoReader']!.properties['Value']).toBe('***');
    expect(JSON.stringify(saves)).not.toContain('r:QX@h');
    expect(JSON.stringify(saves)).not.toContain('e:QZ@h');
  });

  describe('the next run compares by position, never skipping a changed value', () => {
    async function deployTwiceWith(
      template: CloudFormationTemplate,
      readback: (physicalId: string, first: string) => Record<string, unknown>,
      first: string,
      second: string
    ): Promise<unknown> {
      const identity = credentialFingerprint(ambientCredentialConfig());
      recordRecoverableMaskedOutput(identity, PRODUCER, REGION, EXPORT, first);
      await makeEngine().deploy(CONSUMER, template);
      const saved = stateBackend.saveState.mock.calls
        .filter((call) => call[0] === CONSUMER)
        .at(-1)![2] as StackState;
      stateBackend.getState.mockImplementation((stackName: string) =>
        Promise.resolve(
          stackName === PRODUCER
            ? { state: producerState(), etag: 'p' }
            : { state: structuredClone(saved), etag: 'c' }
        )
      );
      provider.readCurrentState = vi.fn((physicalId: string) =>
        Promise.resolve(readback(physicalId, first))
      );
      provider.create.mockClear();
      provider.update.mockClear();
      provider.delete.mockClear();
      stateBackend.saveState.mockClear();
      logLines.length = 0;
      clearRecoverableMaskedOutputs();
      recordRecoverableMaskedOutput(identity, PRODUCER, REGION, EXPORT, second);
      return makeEngine()
        .deploy(CONSUMER, template)
        .then(
          () => 'ok',
          (error: unknown) => error
        );
    }

    async function deployTwice(first: string, second: string): Promise<void> {
      const outcome = await deployTwiceWith(
        consumerTemplate('Fn::ImportValue'),
        (physicalId, value) =>
          physicalId === 'Joined-phys'
            ? { Name: '/c/joined', Type: 'String', Value: `u:${value}@h` }
            : physicalId === 'Whole-phys'
              ? { Name: '/c/whole', Type: 'String', Value: value }
              : { Name: '/c/sub', Type: 'String', Value: `s-${value}` },
        first,
        second
      );
      expect(outcome).toBe('ok');
    }

    const createOnlyTemplate = {
      Resources: {
        Named: {
          Type: 'AWS::SSM::Parameter',
          Properties: {
            Name: { 'Fn::Join': ['', ['/c/', { 'Fn::ImportValue': EXPORT }]] },
            Type: 'String',
            Value: 'v',
          },
        },
      },
    } as CloudFormationTemplate;
    const namedReadback = (_physicalId: string, value: string): Record<string, unknown> => ({
      Name: `/c/${value}`,
      Type: 'String',
      Value: 'v',
    });

    it('never sends a changed value of a CREATE-ONLY key as an in-place update', async () => {
      await deployTwiceWith(createOnlyTemplate, namedReadback, 'QZ', 'QY');

      const sentNames = provider.update.mock.calls
        .filter((call) => call[0] === 'Named')
        .map((call) => (call[3] as Record<string, unknown>)['Name']);
      expect(sentNames, 'an immutable Name was sent in place').toEqual([]);
      expect(
        logLines.some((line) => line.includes('Named.Name carries a NoEcho value')),
        'the readback ceiling never judged the key'
      ).toBe(true);
    });

    // go-to-k/cdkd#3729, as for a recovered value of 4 or more characters: every uncertainty
    // keeps the replacement.
    it('keeps the replacement of a CREATE-ONLY key AWS cannot report', async () => {
      await deployTwiceWith(createOnlyTemplate, () => ({ Type: 'String', Value: 'v' }), 'QZ', 'QZ');

      expect(
        logLines.some((line) =>
          line.includes('Named.Name carries a NoEcho value that AWS could not confirm unchanged')
        )
      ).toBe(true);
      expect(
        provider.update.mock.calls.filter(
          (call) => call[0] === 'Named' && (call[3] as Record<string, unknown>)['Name'] !== undefined
        ),
        'an immutable Name was sent in place'
      ).toEqual([]);
    });

    it('holds an unchanged value of a CREATE-ONLY key in place, replacing nothing', async () => {
      const outcome = await deployTwiceWith(createOnlyTemplate, namedReadback, 'QZ', 'QZ');

      expect(outcome).toBe('ok');
      expect(provider.create).not.toHaveBeenCalled();
      expect(provider.delete).not.toHaveBeenCalled();
      expect(provider.update).not.toHaveBeenCalled();
      expect(JSON.stringify(stateBackend.saveState.mock.calls)).not.toContain('/c/QZ');
    });

    const updatedValue = (logicalId: string): unknown =>
      (
        provider.update.mock.calls.find((call) => call[0] === logicalId)?.[3] as
          | Record<string, unknown>
          | undefined
      )?.['Value'];

    it('sends a changed 2-character value to AWS and keeps it out of the record', async () => {
      await deployTwice('QZ', 'QY');

      expect(updatedValue('Joined')).toBe('u:QY@h');
      expect(updatedValue('Whole')).toBe('QY');
      const saves = JSON.stringify(stateBackend.saveState.mock.calls);
      expect(saves).not.toContain('u:QY@h');
      expect(saves).not.toContain('"QY"');
      expect(provider.create).not.toHaveBeenCalled();
    });

    // As for a recovered value of 4 or more characters: an updatable key is re-sent, never read.
    it('re-sends an unchanged value in place and replaces nothing', async () => {
      await deployTwice('QZ', 'QZ');

      expect(updatedValue('Joined')).toBe('u:QZ@h');
      expect(updatedValue('Whole')).toBe('QZ');
      expect(provider.create).not.toHaveBeenCalled();
      expect(provider.delete).not.toHaveBeenCalled();
      const saves = JSON.stringify(stateBackend.saveState.mock.calls);
      expect(saves).not.toContain('u:QZ@h');
      expect(saves).not.toContain('"QZ"');
    });
  });

  for (const [label, plaintext] of WITH_NUMBER) {
    it(`a NoEcho custom resource's attribute, ${label}: an embedding reader's record holds no plaintext`, async () => {
      provider.create.mockImplementation((logicalId: string) =>
        Promise.resolve(
          logicalId === 'Cr'
            ? { physicalId: 'Cr-phys', attributes: { Token: plaintext }, noEchoAttributes: true }
            : { physicalId: `${logicalId}-phys`, attributes: {} }
        )
      );
      const getAtt = { 'Fn::GetAtt': ['Cr', 'Token'] };
      const template = {
        Resources: {
          Cr: { Type: 'Custom::Token9447', Properties: { ServiceToken: 'arn:aws:lambda:x' } },
          Joined: {
            Type: 'AWS::SSM::Parameter',
            Properties: {
              Name: '/c/joined',
              Type: 'String',
              Value: { 'Fn::Join': ['', ['u:', getAtt, '@h']] },
            },
          },
          Subbed: {
            Type: 'AWS::SSM::Parameter',
            Properties: { Name: '/c/sub', Type: 'String', Value: { 'Fn::Sub': 's-${Cr.Token}' } },
          },
        },
      } as CloudFormationTemplate;

      await makeEngine().deploy(CONSUMER, template);

      expect(sentValue('Joined')).toBe(`u:${plaintext}@h`);
      expect(sentValue('Subbed')).toBe(`s-${plaintext}`);
      const saves = stateBackend.saveState.mock.calls.filter((call) => call[0] === CONSUMER);
      const saved = saves.at(-1)![2] as StackState;
      expect(saved.resources['Joined']!.properties['Value']).toBe('***');
      expect(saved.resources['Subbed']!.properties['Value']).toBe('***');
      expect(JSON.stringify(saves)).not.toContain(`u:${plaintext}@h`);
      expect(JSON.stringify(saves)).not.toContain(`s-${plaintext}`);
      const leaked = logLines.filter(
        (line) => line.includes(`u:${plaintext}@h`) || line.includes(`s-${plaintext}`)
      );
      expect(leaked).toEqual([]);
      expect(logLines.some((line) => /Resolved Fn::Join: (u:)?\*\*\*(@h)?$/.test(line))).toBe(
        true
      );
    });
  }

  for (const [label, plaintext] of WITH_NUMBER) {
    it(`a nested child's recovered output, ${label}: the parent's record and log lines hold no plaintext`, async () => {
      // What `readChildOutputsAsAttributes` returns for a child output this run masked and recovered.
      provider.create.mockImplementation((logicalId: string) =>
        Promise.resolve(
          logicalId === 'Child'
            ? {
                physicalId: 'Child-phys',
                attributes: { 'Outputs.Token': plaintext },
                noEchoAttributeNames: ['Outputs.Token'],
              }
            : { physicalId: `${logicalId}-phys`, attributes: {} }
        )
      );
      const getAtt = { 'Fn::GetAtt': ['Child', 'Outputs.Token'] };
      const template = {
        Resources: {
          Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'u' } },
          Joined: {
            Type: 'AWS::SSM::Parameter',
            Properties: {
              Name: '/c/joined',
              Type: 'String',
              Value: { 'Fn::Join': ['', ['u:', getAtt, '@h']] },
            },
          },
          Whole: {
            Type: 'AWS::SSM::Parameter',
            Properties: { Name: '/c/whole', Type: 'String', Value: getAtt },
          },
        },
        Outputs: { Again: { Value: getAtt } },
      } as CloudFormationTemplate;

      await makeEngine().deploy(CONSUMER, template);

      expect(sentValue('Joined')).toBe(`u:${plaintext}@h`);
      const saves = stateBackend.saveState.mock.calls.filter((call) => call[0] === CONSUMER);
      const saved = saves.at(-1)![2] as StackState;
      expect(saved.resources['Joined']!.properties['Value']).toBe('***');
      expect(saved.resources['Whole']!.properties['Value']).toBe('***');
      expect(saved.resources['Child']!.attributes?.['Outputs.Token']).toBe('***');
      expect(saved.outputs['Again']).toBe('***');
      expect(JSON.stringify(saves)).not.toContain(`u:${plaintext}@h`);
      expect(JSON.stringify(saves)).not.toContain(`"${plaintext}"`);
      const leaked = logLines.filter(
        (line) =>
          line.includes(`u:${plaintext}@h`) ||
          new RegExp(`(^|[^A-Z])${plaintext}([^A-Z]|$)`).test(line)
      );
      expect(leaked).toEqual([]);
    });
  }
});
