/**
 * A value `Fn::ToJsonString` places inside a JSON string is escaped once the deploy resolves it,
 * and the escaped spelling of a secret is masked wherever the plain one is (go-to-k/cdkd#9909).
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';

const lines = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const capture = (...args: unknown[]): void => {
    lines.push(args.map(String).join(' '));
  };
  const fns = {
    setLevel: () => undefined,
    getLevel: () => 'debug',
    debug: capture,
    info: capture,
    warn: capture,
    error: capture,
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { escapesSecret, noteSecretEscaped, withConsumptionScope } from '../../../src/deployment/secret-redaction/consumed-references.js';
import { foldRecording, openRecordingScope } from '../../../src/deployment/secret-redaction/recording.js';
import { intrinsicLeafResolutionOf } from '../../../src/deployment/secret-redaction/pairs.js';
import { jsonTextNode } from '../../../src/utils/json-text-mark.js';

const EXPR = '{{resolve:secretsmanager:prod/child/db:SecretString:password::}}';
const QUOTED = 'pa"ss\\word-9909';
const PLAIN = 'password-9909-long';
const escaped = (text: string): string => JSON.stringify(text).slice(1, -1);

const document = (depth: number, node: unknown = { Ref: 'Pw' }): unknown => ({
  'Fn::Join': ['', ['{"user":"u","pw":"', jsonTextNode(node, depth), '"}']],
});
const template = (value: unknown): CloudFormationTemplate => ({
  Parameters: { Pw: { Type: 'String' }, Stage: { Type: 'String' } },
  Resources: {
    R: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: value } },
  },
  Outputs: { O: { Value: value } },
});

function child() {
  let state: StackState | null = null;
  const journal: unknown[] = [];
  const provider = {
    create: vi.fn(async () => ({ physicalId: 'p' })),
    update: vi.fn(async () => ({ physicalId: 'p', wasReplaced: false })),
    delete: vi.fn(),
    getAttribute: vi.fn(),
    readCurrentState: vi.fn(async () => undefined),
  };
  let changes: Map<string, ResourceChange> | undefined;
  const real = new DiffCalculator();
  const diff = {
    calculateDiff: async (...args: unknown[]) =>
      (changes = await (real.calculateDiff as (...x: unknown[]) => Promise<typeof changes>).apply(
        real,
        args
      )),
    hasChanges: (c: unknown) => real.hasChanges(c as never),
    filterByType: (c: Map<string, ResourceChange>, t: string) =>
      [...c.values()].filter((x) => x.changeType === t),
  };
  const deploy = async (value: unknown, secret: string, stage = 'dev'): Promise<void> => {
    const engine = new DeployEngine(
      {
        getState: async () => ({ state, etag: state === null ? undefined : 'e' }),
        saveState: async (_s: string, _r: string, saved: StackState) => {
          state = structuredClone(saved);
          return 'etag';
        },
        loadRollbackJournal: async () => null,
        purgeRollbackJournalVersions: async () => undefined,
        rollbackJournalReadAbsent: () => false,
        warmConnections: async () => undefined,
        appendRollbackJournalSegment: async (...args: unknown[]) => {
          journal.push(structuredClone(args.filter((a) => typeof a !== 'function')));
        },
        popRollbackJournalSegment: vi.fn(),
        deleteRollbackJournal: vi.fn(),
      } as never,
      {
        acquireLockWithRetry: async () => true,
        releaseLock: vi.fn(),
        listRetiringExports: async () => undefined,
      } as never,
      {
        buildGraph: () => ({}),
        getExecutionLevels: () => [['R']],
        getDirectDependencies: () => [],
      } as never,
      diff as never,
      {
        getProvider: () => provider,
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: () => [],
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      {
        dryRun: false,
        noRollback: true,
        parameters: { Pw: secret, Stage: stage },
        inheritedSecrets: new Map([[secret, EXPR]]),
        passedParameterClasses: new Map([['Pw', 'secret'], ['Stage', 'clean']]),
        parentStackInfo: {
          parentStack: 'Parent',
          parentLogicalId: 'Child',
          parentRegion: 'us-east-1',
        },
      },
      'us-east-1'
    );
    await engine.deploy('Parent~Child', template(value));
  };
  return { deploy, provider, journal, state: () => state!, change: () => changes?.get('R') };
}

/** Every spelling of the secret a reader of a log or a file could decode. */
const spellings = (secret: string): string[] => [
  secret,
  escaped(secret),
  escaped(escaped(secret)),
  escaped(escaped(escaped(secret))),
];

describe('a secret inside a JSON string', () => {
  beforeEach(() => {
    lines.length = 0;
  });

  const nested = (depth: number): unknown => (depth === 1 ? document(1) : document(2));
  it.each([1, 2])('reaches AWS escaped, %i deep, and is stored and logged masked', async (depth) => {
    const h = child();
    await h.deploy(nested(depth), QUOTED);
    const sent = (h.provider.create.mock.calls as unknown[][])[0]![2] as { Value: string };
    let read = sent.Value;
    expect(read).toBe(
      `{"user":"u","pw":"${depth === 1 ? escaped(QUOTED) : escaped(escaped(QUOTED))}"}`
    );
    if (depth === 1) expect((JSON.parse(read) as { pw: string }).pw).toBe(QUOTED);
    read = JSON.stringify([h.state(), h.journal, lines]);
    for (const text of spellings(QUOTED)) {
      expect(read).not.toContain(escaped(text));
      expect(lines.join('\n')).not.toContain(text);
    }
    expect(h.state().resources['R']!.properties['Value']).toBe('***');
  });

  it.each(
    ['Z"', '"', '\\', 'x\\y'].flatMap((secret) =>
      [1, 2].flatMap((depth) => [
        { secret, depth, where: 'alone', value: jsonTextNode({ Ref: 'Pw' }, depth) },
        { secret, depth, where: 'embedded', value: document(depth) },
        {
          secret,
          depth,
          where: 'under another function',
          value: { 'Fn::Sub': ['${V}-${Stage}', { V: { 'Fn::Select': [0, [document(depth)]] } }] },
        },
      ])
    )
  )('stores a short secret nowhere ($secret, $depth deep, $where)', async ({ secret, depth, value }) => {
    const h = child();
    await h.deploy(value, secret);
    const sent = (h.provider.create.mock.calls as unknown[][])[0]![2] as { Value: string };
    const text = depth === 1 ? escaped(secret) : escaped(escaped(secret));
    expect(sent.Value).toContain(text);
    expect(h.state().resources['R']!.properties['Value']).toBe('***');
    expect(h.state().outputs).toEqual({ O: '***' });
    expect(JSON.stringify([h.state(), h.journal])).not.toContain(JSON.stringify(sent.Value));
    await h.deploy(value, secret);
    expect(h.provider.update).not.toHaveBeenCalled();
  });

  it.each([
    ['with characters JSON escapes', QUOTED],
    ['without them', PLAIN],
  ])('sends nothing on an unchanged redeploy (%s), and sends an edit', async (_name, secret) => {
    const h = child();
    await h.deploy(document(1), secret);
    await h.deploy(document(1), secret);
    expect(h.change()?.changeType).toBe('NO_CHANGE');
    expect(h.provider.update).not.toHaveBeenCalled();
    const edited = {
      'Fn::Join': ['', ['{"user":"v","pw":"', jsonTextNode({ Ref: 'Pw' }, 1), '"}']],
    };
    await h.deploy(edited, secret);
    expect(h.provider.update).toHaveBeenCalledTimes(1);
  });

  it('sends a change of a plain parameter beside the secret', async () => {
    const h = child();
    const value = {
      'Fn::Join': ['', [jsonTextNode({ Ref: 'Pw' }, 1), jsonTextNode({ Ref: 'Stage' }, 1)]],
    };
    await h.deploy(value, QUOTED, 'dev');
    await h.deploy(value, QUOTED, 'dev');
    expect(h.provider.update).not.toHaveBeenCalled();
    await h.deploy(value, QUOTED, 'prod');
    expect(h.provider.update).toHaveBeenCalledTimes(1);
  });
});

describe('Fn::Sub over a value inside a JSON string', () => {
  const resolve = (node: unknown, parameters: Record<string, unknown>): Promise<unknown> =>
    new IntrinsicFunctionResolver('us-east-1').resolve(node, {
      template: { Parameters: { P: { Type: 'String' }, L: { Type: 'CommaDelimitedList' } }, Resources: {} },
      resources: {},
      parameters,
    } as never);

  it.each(['a"b', 'a\\b', 'line\nbreak\ttab', '\u0001', 'plain', '$& $1 ${P}', '\u96ea'])(
    'writes %j as JSON does',
    async (value) => {
      expect(await resolve(jsonTextNode({ Ref: 'P' }, 1), { P: value })).toBe(escaped(value));
      expect(await resolve(jsonTextNode({ Ref: 'P' }, 2), { P: value })).toBe(
        escaped(escaped(value))
      );
    }
  );

  it('refuses a list there, and leaves other variables alone', async () => {
    await expect(resolve(jsonTextNode({ Ref: 'L' }, 1), { L: ['a', 'b'] })).rejects.toThrow(/list/);
    expect(await resolve({ 'Fn::Sub': ['${V}', { V: { Ref: 'P' } }] }, { P: 'a"b' })).toBe('a"b');
  });
});

describe('what the resolver records of an escaped value', () => {
  it('claims no position inside it, and prints none of it', async () => {
    lines.length = 0;
    const node = jsonTextNode({ 'Fn::Join': ['', [{ Ref: 'P' }, '|x"']] }, 1);
    const bag = new Map<string, string>();
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const text = await resolver.resolve(node, {
      template: { Parameters: { P: { Type: 'String', NoEcho: true } }, Resources: {} },
      resources: {},
      parameters: { P: QUOTED },
      recordedSecretValues: bag,
    } as never);
    expect(text).toBe(escaped(`${QUOTED}|x"`));
    const { input, substitutions, complete, parameterSpans } = intrinsicLeafResolutionOf(bag, node)!;
    expect({ input, substitutions, complete, parameterSpans }).toEqual({
      input: text,
      substitutions: [],
      complete: false,
      parameterSpans: [],
    });
    const logged = lines.filter((line) => line.startsWith('Resolved Fn::Sub'));
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) expect(line).toBe('Resolved Fn::Sub: ***');
  });

  it('takes no public value for a secret', async () => {
    lines.length = 0;
    const node = { 'Fn::Base64': jsonTextNode({ Ref: 'P' }, 1) };
    const bag = new Map([[QUOTED, EXPR]]);
    await new IntrinsicFunctionResolver('us-east-1').resolve(node, {
      template: { Parameters: { P: { Type: 'String' } }, Resources: {} },
      resources: {},
      parameters: { P: 'a"b' },
      recordedSecretValues: bag,
    } as never);
    expect([...bag.keys()]).toEqual([QUOTED]);
    expect(lines.filter((line) => line.startsWith('Resolved Fn::Sub')).join()).not.toContain('***');
  });

  it('masks a short secret an attribute echoes', async () => {
    const node = jsonTextNode({ 'Fn::GetAtt': ['R', 'Echo'] }, 1);
    for (const [secret, echoes] of [['Z"', true], ['Q"', false]] as const) {
      const bag = new Map([[secret, EXPR]]);
      await withConsumptionScope(node, async () =>
        new IntrinsicFunctionResolver('us-east-1').resolve(node, {
          template: { Resources: { R: { Type: 'Custom::R', Properties: {} } } },
          resources: {
            R: { physicalId: 'r', resourceType: 'Custom::R', properties: {}, attributes: { Echo: 'aaZ"b' } },
          },
          parameters: {},
          recordedSecretValues: bag,
        } as never)
      );
      expect(escapesSecret(bag, node)).toBe(echoes);
    }
  });

  it('is known to every bag the recording reaches', async () => {
    const pass = new Map<string, string>();
    const carried = { 'secret-consumption': 'carry' } as never;
    const scope = openRecordingScope(pass, carried).secrets;
    const node = {};
    await withConsumptionScope(node, async () => noteSecretEscaped(scope));
    expect(escapesSecret(pass, node)).toBe(true);
    const into = new Map<string, string>();
    foldRecording(pass, into, carried);
    expect(escapesSecret(into, node)).toBe(true);
  });
});
