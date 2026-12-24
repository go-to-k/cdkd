/**
 * A secret an attribute repeats keeps its secrecy in every reader of that
 * attribute: the reader's record, the outputs, the exports index, the rollback
 * journal and the log lines hold the reference or the mask, never the value,
 * and an unchanged redeploy sends nothing.
 *
 * The real `DeployEngine`, resolver and diff run over every producer shape x
 * reader shape below. Provider attributes repeat the properties sent, as an SSM
 * parameter's `Value` does.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { getCurrentResourceSecrets } from '../../../src/deployment/resource-secrets-scope.js';
import { passedParameterClassesOf } from '../../../src/deployment/masked-property-fingerprints.js';
import { snapshotPassProvenance } from '../../../src/deployment/secret-redaction/reference-provenance.js';
import {
  carriesInheritedRedaction,
  passedNoEchoParametersOf,
} from '../../../src/deployment/secret-redaction.js';
import { resolveImportedProperties } from '../../../src/cli/commands/import.js';
import { scrubStack } from '../../../src/cli/commands/scrub.js';
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import { getLogger } from '../../../src/utils/logger.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';

const H = vi.hoisted(() => ({
  lines: [] as string[],
  secrets: new Map<string, string>(),
  calls: 0,
}));

vi.mock('../../../src/utils/logger.js', () => {
  const push = (...args: unknown[]): void => {
    H.lines.push(args.map(String).join(' '));
  };
  const logger = (): Record<string, unknown> => ({
    debug: push,
    info: push,
    warn: push,
    error: push,
    child: () => logger(),
    getLevel: () => 'debug',
    setLevel: () => {},
  });
  return { getLogger: () => logger() };
});
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FakeSecretsManagerClient {
    readonly config = { region: async () => 'us-east-1' };
    async send(command: { input?: { SecretId?: string } }): Promise<unknown> {
      return { SecretString: H.secrets.get(command.input?.SecretId ?? '') };
    }
    destroy(): void {}
  }
  return { ...actual, SecretsManagerClient: FakeSecretsManagerClient };
});
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = {
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      config: { region: async () => 'us-east-1' },
      send: async (command: { input?: { SecretId?: string } }) => {
        H.calls += 1;
        const id = command.input?.SecretId ?? '';
        const value = H.secrets.get(id);
        if (value === undefined) {
          throw Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
        }
        return {
          SecretString: value,
          VersionId: 'v1',
          ARN: `arn:aws:secretsmanager:us-east-1:123456789012:secret:${id}-AbCdEf`,
        };
      },
    },
    ssm: {
      config: { region: async () => 'us-east-1' },
      send: async (command: { input?: { Name?: string } }) => ({
        Parameter: { Name: command.input?.Name, Type: 'String', Value: 'public-image-id', Version: 1 },
      }),
    },
  };
  return { getAwsClients: () => clients };
});
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));
vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FencedKMSClient {
    async send(): Promise<unknown> {
      throw Object.assign(new Error('fenced'), { name: 'AccessDeniedException' });
    }
    destroy(): void {}
  }
  return { ...actual, KMSClient: FencedKMSClient };
});

const A = 'QZXWVUTSRP-LKJHGFDSAM';
const TOKEN = '{{resolve:secretsmanager:s-a}}';
const SHORT_TOKEN = '{{resolve:secretsmanager:s-short}}';
const NOECHO = 'NNBBVVCCXX-ZZLLKKJJHH';

beforeEach(() => {
  H.lines.length = 0;
  H.calls = 0;
  H.secrets.clear();
  H.secrets.set('s-a', A);
  H.secrets.set('s-short', 'q7-Zk');
});

const split = (leaf: unknown, i = 0): unknown => ({ 'Fn::Select': [i, { 'Fn::Split': ['-', leaf] }] });

/** Producer shapes, with the text that must never appear. */
const PRODUCERS: Record<string, { value: unknown; never: string[]; stored: 'token' | 'mask' }> = {
  whole: { value: TOKEN, never: ['QZXWVUTSRP', 'LKJHGFDSAM'], stored: 'token' },
  assembled: {
    value: { 'Fn::Join': ['', ['{{resolve:secretsmanager:', 's-a', '}}']] },
    never: ['QZXWVUTSRP', 'LKJHGFDSAM'],
    stored: 'token',
  },
  piece: { value: split(TOKEN), never: ['QZXWVUTSRP'], stored: 'mask' },
  joinedPiece: {
    value: { 'Fn::Join': [':', ['pre', split(TOKEN, 1)]] },
    never: ['LKJHGFDSAM'],
    stored: 'mask',
  },
  subPiece: {
    value: { 'Fn::Sub': ['h=${X}', { X: split(TOKEN) }] },
    never: ['QZXWVUTSRP'],
    stored: 'mask',
  },
  base64: {
    value: { 'Fn::Base64': TOKEN },
    never: ['QZXWVUTSRP', Buffer.from(A).toString('base64').slice(0, 12)],
    stored: 'mask',
  },
  shortPiece: { value: split(SHORT_TOKEN, 1), never: ['Zk'], stored: 'mask' },
  noEcho: { value: { Ref: 'Np' }, never: ['NNBBVVCCXX', 'ZZLLKKJJHH'], stored: 'mask' },
  noEchoPiece: { value: split({ Ref: 'Np' }), never: ['NNBBVVCCXX'], stored: 'mask' },
};

/** Reader shapes over one `Fn::GetAtt`. */
const READERS: Record<string, unknown> = {
  whole: { 'Fn::GetAtt': ['P', 'Value'] },
  dotted: { 'Fn::GetAtt': 'P.Value' },
  bareSub: { 'Fn::Sub': '${P.Value}' },
  sub: { 'Fn::Sub': 'x/${P.Value}/y' },
  subVariable: { 'Fn::Sub': ['x/${V}/y', { V: { 'Fn::GetAtt': ['P', 'Value'] } }] },
  join: { 'Fn::Join': ['/', ['x', { 'Fn::GetAtt': ['P', 'Value'] }]] },
  base64: { 'Fn::Base64': { 'Fn::GetAtt': ['P', 'Value'] } },
  selected: { 'Fn::Select': [0, [{ 'Fn::GetAtt': ['P', 'Value'] }, 'z']] },
  conditional: { 'Fn::If': ['Yes', { 'Fn::GetAtt': ['P', 'Value'] }, 'z'] },
  split: { 'Fn::Select': [0, { 'Fn::Split': ['=', { 'Fn::GetAtt': ['P', 'Value'] }] }] },
};

interface Engine {
  deploy(template: CloudFormationTemplate, fail?: readonly string[]): Promise<unknown>;
  sent: Map<string, Record<string, unknown>>;
  ops: string[];
  written: string[];
  state: () => StackState;
  mutate: (edit: (state: StackState) => void) => void;
}

interface EngineOptions {
  options?: Record<string, unknown>;
  onCreate?: (type: string, props: Record<string, unknown>) => Promise<void>;
}

function engine(levels: string[][], given: EngineOptions = {}): Engine {
  const live = new Map<string, Record<string, unknown>>();
  const sent = new Map<string, Record<string, unknown>>();
  const ops: string[] = [];
  const written: string[] = [];
  let failing: readonly string[] = [];
  let state: StackState | null = null;
  const provider = {
    create: async (id: string, type: string, props: Record<string, unknown>) => {
      await given.onCreate?.(type, props);
      if (failing.includes(id)) throw new Error('create failed');
      ops.push(`create ${id}`);
      sent.set(id, structuredClone(props));
      live.set(`param-${id}`, structuredClone(props));
      return { physicalId: `param-${id}`, attributes: structuredClone(props) };
    },
    update: async (id: string, physicalId: string, _t: string, props: Record<string, unknown>) => {
      if (failing.includes(id)) throw new Error('update failed');
      ops.push(`update ${id}`);
      sent.set(id, structuredClone(props));
      live.set(physicalId, structuredClone(props));
      return { physicalId, wasReplaced: false, attributes: structuredClone(props) };
    },
    delete: async (id: string) => {
      ops.push(`delete ${id}`);
    },
    getAttribute: async (physicalId: string, _type: string, attribute: string) =>
      live.get(physicalId)?.[attribute],
    readCurrentState: async (physicalId: string) => structuredClone(live.get(physicalId)),
    import: async ({ knownPhysicalId: id }: { knownPhysicalId?: string }) =>
      id !== undefined && live.has(id)
        ? { physicalId: id, attributes: structuredClone(live.get(id)) }
        : null,
  };
  const backend = {
    getState: async () => ({ state, etag: state === null ? undefined : 'e' }),
    saveState: async (_s: string, _r: string, saved: StackState) => {
      const json = JSON.stringify(saved);
      written.push(`state ${json}`);
      state = JSON.parse(json) as StackState;
      return 'etag';
    },
    listStacks: async () => [],
    loadRollbackJournal: async () => null,
    purgeRollbackJournalVersions: async () => undefined,
    rollbackJournalReadAbsent: () => false,
    warmConnections: async () => undefined,
    appendRollbackJournalSegment: async (...args: unknown[]) => {
      written.push(`journal ${JSON.stringify(args)}`);
    },
    popRollbackJournalSegment: async () => undefined,
    deleteRollbackJournal: async () => undefined,
  };
  const exportIndex = {
    prefetch: async () => undefined,
    lookup: async () => undefined,
    patchEntry: async () => true,
    updateForStack: async (...args: unknown[]) => {
      written.push(`exports ${JSON.stringify(args.slice(0, 3))}`);
    },
  };
  const before = (id: string): string[] => {
    const at = levels.findIndex((level) => level.includes(id));
    return at > 0 ? levels[at - 1]! : [];
  };
  return {
    async deploy(template, fail = []) {
      failing = fail;
      const e = new DeployEngine(
        backend as never,
        { acquireLockWithRetry: async () => true, releaseLock: async () => undefined } as never,
        {
          buildGraph: () => ({}),
          getExecutionLevels: () => levels,
          getDirectDependencies: (_d: unknown, id: string) => before(id),
        } as never,
        new DiffCalculator() as never,
        {
          getProvider: () => provider,
          getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
          getRegisteredTypes: () => [],
          validateResourceTypes: () => undefined,
          validateResourceProperties: () => undefined,
        } as never,
        { dryRun: false, noRollback: false, parameters: { Np: NOECHO }, ...given.options } as never,
        'us-east-1',
        exportIndex as never
      );
      return e.deploy('stack', structuredClone(template));
    },
    sent,
    ops,
    written,
    state: () => state!,
    mutate: (edit) => {
      const copy = structuredClone(state!);
      edit(copy);
      state = copy;
    },
  };
}

const parameter = (value: unknown, extra: Record<string, unknown> = {}): unknown => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value: structuredClone(value), ...extra },
});

function templateFor(
  producer: unknown,
  opts: { extra?: Record<string, unknown>; producerExtra?: Record<string, unknown> } = {}
): CloudFormationTemplate {
  return {
    Parameters: { Np: { Type: 'String', NoEcho: true } },
    Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
    Resources: {
      P: parameter(producer, opts.producerExtra),
      ...Object.fromEntries(
        Object.entries(READERS).map(([name, value]) => [`R${name}`, parameter(value, opts.extra)])
      ),
      Chain: parameter({ 'Fn::GetAtt': ['Rwhole', 'Value'] }, opts.extra),
      Public: parameter({ 'Fn::GetAtt': ['P', 'Type'] }, opts.extra),
    },
    Outputs: Object.fromEntries(
      Object.entries(READERS).map(([name, value]) => [
        `O${name}`,
        { Value: structuredClone(value), Export: { Name: `export-${name}` } },
      ])
    ),
  } as unknown as CloudFormationTemplate;
}
const LEVELS = [['P'], [...Object.keys(READERS).map((n) => `R${n}`), 'Public'], ['Chain']];

function leaks(e: Engine, never: readonly string[], result: unknown): string[] {
  const out: string[] = [];
  const look = (where: string, text: string): void => {
    for (const secret of never) {
      const spellings = [secret, Buffer.from(secret).toString('base64').replace(/=+$/, '').slice(0, -1)];
      for (const s of spellings) {
        const at = text.indexOf(s);
        if (at >= 0) out.push(`${where}: ${text.slice(Math.max(0, at - 90), at)}<secret>`);
      }
    }
  };
  for (const text of e.written) look('written', text);
  for (const line of H.lines) look('log', line);
  look('result', JSON.stringify(result ?? null));
  return out;
}

/** The records and outputs an older cdkd wrote: every reader in the clear. */
function writeInTheClear(e: Engine, sent: Record<string, Record<string, unknown>>): void {
  e.mutate((state) => {
    for (const [id, record] of Object.entries(state.resources)) {
      if (id === 'P' || id === 'Public') continue;
      const raw = record as unknown as Record<string, unknown>;
      raw['properties'] = structuredClone(sent[id]);
      raw['attributes'] = structuredClone(sent[id]);
      raw['observedProperties'] = structuredClone(sent[id]);
      for (const key of Object.keys(raw)) {
        if (/^masked|^derivedSecret|^noEcho|^referenceProvenance/.test(key)) delete raw[key];
      }
    }
    for (const name of Object.keys(state.outputs)) {
      const reader = sent[`R${name.replace(/^O|^export-/, '')}`];
      if (reader !== undefined) (state.outputs as Record<string, unknown>)[name] = reader['Value'];
    }
  });
}

const live = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : JSON.stringify(value);

describe('a producer that moves', () => {
  for (const [from, to] of [
    [split(TOKEN), split(TOKEN, 1)],
    [TOKEN, split(TOKEN)],
    [split(TOKEN), TOKEN],
    [TOKEN, 'public-text'],
    ['public-text', split(TOKEN)],
  ]) {
    const title = `${JSON.stringify(from)} to ${JSON.stringify(to)}`;
    it(`sends the new value to every reader: ${title}`, async () => {
      const e = engine(LEVELS);
      await e.deploy(templateFor(from));
      e.ops.length = 0;
      const result = await e.deploy(templateFor(to));
      const p = live(e.sent.get('P')!['Value']);
      expect(e.sent.get('Rwhole')!['Value']).toBe(p);
      expect(e.sent.get('Rsub')!['Value']).toBe(`x/${p}/y`);
      expect(e.sent.get('RbareSub')!['Value']).toBe(p);
      expect(e.sent.get('Chain')!['Value']).toBe(p);
      expect(leaks(e, ['QZXWVUTSRP', 'LKJHGFDSAM'], result)).toEqual([]);
      e.ops.length = 0;
      await e.deploy(templateFor(to));
      expect(e.ops).toEqual([]);
    });

    for (const repairedFirst of [true, false]) {
      it(`sends it when an older cdkd wrote the record, repaired first ${repairedFirst}: ${title}`, async () => {
        const e = engine(LEVELS);
        await e.deploy(templateFor(from));
        const sent = Object.fromEntries([...e.sent].map(([id, props]) => [id, structuredClone(props)]));
        writeInTheClear(e, sent);
        if (repairedFirst) await e.deploy(templateFor(from));
        await e.deploy(templateFor(to), Object.keys(READERS).map((n) => `R${n}`)).catch(() => undefined);
        await e.deploy(templateFor(to));
        const p = live(e.sent.get('P')!['Value']);
        expect(e.sent.get('Rwhole')!['Value']).toBe(p);
        expect(e.sent.get('Rjoin')!['Value']).toBe(`x/${p}`);
        expect(leaks({ ...e, written: [e.written.at(-1)!] }, ['QZXWVUTSRP', 'LKJHGFDSAM'], undefined)).toEqual([]);
      });
    }

    it(`sends it on the next deploy after the readers failed: ${title}`, async () => {
      const e = engine(LEVELS);
      await e.deploy(templateFor(from));
      const readers = [...Object.keys(READERS).map((n) => `R${n}`)];
      await e.deploy(templateFor(to), readers).catch((error: unknown) => H.lines.push(String(error)));
      await e.deploy(templateFor(to));
      const p = live(e.sent.get('P')!['Value']);
      expect(e.sent.get('Rwhole')!['Value']).toBe(p);
      expect(e.sent.get('Rjoin')!['Value']).toBe(`x/${p}`);
      expect(leaks(e, ['QZXWVUTSRP', 'LKJHGFDSAM'], undefined)).toEqual([]);
    });
  }
});

describe('an attribute the record does not hold, read from AWS', () => {
  for (const [type, attribute] of [
    ['AWS::SSM::Parameter', 'Value'],
    ['AWS::Lambda::Function', 'Description'],
    ['AWS::Events::Rule', 'Description'],
  ] as const) {
    for (const [name, producer] of Object.entries(PRODUCERS)) {
      it(`${type} ${attribute} holding ${name}`, async () => {
        const e = engine([['P'], Object.keys(READERS).map((n) => `R${n}`)]);
        const read = (node: unknown): unknown =>
          JSON.parse(JSON.stringify(node).replaceAll('Value', attribute));
        const template = (readers: boolean) =>
          ({
            Parameters: { Np: { Type: 'String', NoEcho: true, Default: NOECHO } },
            Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
            Resources: {
              P: { Type: type, Properties: { [attribute]: producer.value } },
              ...(readers &&
                Object.fromEntries(Object.entries(READERS).map(([n, node]) => [`R${n}`, parameter(read(node))]))),
            },
            ...(readers && { Outputs: { O: { Value: { 'Fn::GetAtt': ['P', attribute] } } } }),
          }) as never;
        const forget = (): void =>
          e.mutate((s) => {
            s.resources['P']!.attributes = {};
          });
        await e.deploy(template(false));
        const held = live(e.sent.get('P')![attribute]);
        forget();
        H.lines.length = 0;
        const result = await e.deploy(template(true));
        expect(e.sent.get('Rwhole')!['Value']).toBe(held);
        expect(e.sent.get('Rjoin')!['Value']).toBe(`x/${held}`);
        expect(leaks(e, producer.never, result)).toEqual([]);
        expect(e.state().resources['Rwhole']!.properties['Value']).toEqual(
          e.state().resources['P']!.properties[attribute]
        );
        forget();
        e.ops.length = 0;
        H.lines.length = 0;
        const second = await e.deploy(template(true));
        if (!name.startsWith('noEcho')) {
          expect(e.ops).toEqual([]);
          expect(H.lines.some((line) => line.includes('No changes detected'))).toBe(true);
        }
        expect(leaks(e, producer.never, second)).toEqual([]);
      });
    }
  }

  it('a new reader of an attribute an older cdkd recorded in the clear stores nothing of it', async () => {
    const e = engine([['P'], ['R']]);
    const template = (readers: boolean) =>
      ({
        Resources: {
          P: parameter(split(TOKEN)),
          ...(readers && { R: parameter({ 'Fn::GetAtt': ['P', 'Value'] }) }),
        },
      }) as never;
    await e.deploy(template(false));
    e.mutate((s) => {
      s.resources['P']!.attributes = { Value: 'QZXWVUTSRP' };
    });
    await e.deploy(template(true));
    expect(e.sent.get('R')!['Value']).toBe('QZXWVUTSRP');
    expect(e.state().resources['R']!.properties['Value']).toBe('***');
  });

  it('a value from before a rotation is masked', async () => {
    const e = engine([['P'], ['R']]);
    const template = (readers: boolean) =>
      ({
        Resources: {
          P: parameter('{{resolve:secretsmanager:s-rot}}'),
          ...(readers && { R: parameter({ 'Fn::GetAtt': ['P', 'Value'] }) }),
        },
      }) as never;
    H.secrets.set('s-rot', A);
    await e.deploy(template(false));
    e.mutate((s) => {
      s.resources['P']!.attributes = {};
    });
    H.secrets.set('s-rot', 'NEWVALUEXX-ROTATEDYYY');
    const result = await e.deploy(template(true));
    expect(e.sent.get('R')!['Value']).toBe(A);
    expect(e.state().resources['R']!.properties['Value']).toBe('***');
    expect(leaks(e, ['QZXWVUTSRP', 'LKJHGFDSAM', 'NEWVALUEXX'], result)).toEqual([]);
  });
});

it('a reader whose old record was repaired in a failed update is sent a later move of its producer', async () => {
  const e = engine([['P'], ['R']]);
  const template = (piece: number, description: string) =>
    ({
      Resources: {
        P: parameter(split(TOKEN, piece)),
        R: parameter({ 'Fn::GetAtt': ['P', 'Value'] }, { Description: description as never }),
      },
    }) as never;
  await e.deploy(template(0, 'a'));
  const sent = Object.fromEntries([...e.sent].map(([id, props]) => [id, structuredClone(props)]));
  writeInTheClear(e, sent);
  await e.deploy(template(0, 'b'), ['R']).catch(() => undefined);
  await e.deploy(template(1, 'a'));
  expect(e.sent.get('R')!['Value']).toBe('LKJHGFDSAM');
  expect(leaks({ ...e, written: [e.written.at(-1)!] }, ['QZXWVUTSRP', 'LKJHGFDSAM'], undefined)).toEqual([]);
});

it('an inlined piece an older cdkd recorded in the clear is sent again after its update failed', async () => {
  const e = engine([['R']]);
  const template = (piece: number) => ({ Resources: { R: parameter(split(TOKEN, piece)) } }) as never;
  await e.deploy(template(0));
  const sent = Object.fromEntries([...e.sent].map(([id, props]) => [id, structuredClone(props)]));
  writeInTheClear(e, sent);
  await e.deploy(template(1), ['R']).catch(() => undefined);
  await e.deploy(template(1));
  expect(e.sent.get('R')!['Value']).toBe('LKJHGFDSAM');
});

it('an old record whose failed update did not touch the piece is not marked for sending', async () => {
  const e = engine([['R']]);
  const template = (description: string) =>
    ({ Resources: { R: parameter(split(TOKEN), { Description: description as never }) } }) as never;
  await e.deploy(template('a'));
  const sent = Object.fromEntries([...e.sent].map(([id, props]) => [id, structuredClone(props)]));
  writeInTheClear(e, sent);
  await e.deploy(template('b'), ['R']).catch(() => undefined);
  expect(e.state().resources['R']!.properties['Value']).toBe('***');
  expect(JSON.stringify(e.state().resources['R'])).not.toContain('unproven');
});

for (const [name, producer] of Object.entries(PRODUCERS)) {
  // cdkd cannot tell whether a reader holds a `NoEcho` value it recorded as the mask, so it reads
  // the producer back from AWS and sends the reader that value again.
  const resent = (ids: string[]): string[] =>
    name.startsWith('noEcho')
      ? [...Object.keys(READERS).map((n) => `R${n}`), 'Chain'].map((id) => `update ${id}`).sort()
      : ids;
  describe(`a producer that holds ${name}`, () => {
    it('no reader stores, publishes or prints it, and an unchanged redeploy sends nothing', async () => {
      const e = engine(LEVELS);
      const template = templateFor(producer.value);
      const first = await e.deploy(template);
      expect(leaks(e, producer.never, first)).toEqual([]);

      const p = live(e.sent.get('P')!['Value']);
      expect(e.sent.get('Rwhole')!['Value']).toBe(p);
      expect(e.sent.get('Rsub')!['Value']).toBe(`x/${p}/y`);
      const records = e.state().resources;
      const stored = producer.stored === 'token' ? TOKEN : '***';
      for (const id of ['P', 'Rwhole', 'Rdotted', 'RbareSub', 'Rconditional', 'Chain']) {
        expect(records[id]!.properties['Value'], id).toBe(stored);
        expect(records[id]!.attributes!['Value'], id).toBe(stored);
      }
      expect(records['Public']!.properties['Value']).toBe('String');
      if (producer.stored === 'mask' && !name.startsWith('noEcho')) {
        expect((records['Rwhole'] as { derivedSecretLeaves?: unknown }).derivedSecretLeaves).toEqual([['Value']]);
      }

      const before = JSON.stringify(e.state().resources);
      e.ops.length = 0;
      const second = await e.deploy(template);
      expect(e.sent.get('Rwhole')!['Value']).toBe(p);
      expect(leaks(e, producer.never, second)).toEqual([]);
      const after = e.state().resources;
      for (const [id, record] of Object.entries(JSON.parse(before) as typeof after)) {
        // A value under the needle floor gets its input fingerprint on the second save.
        if (id === 'P') delete (after[id] as unknown as Record<string, unknown>)['maskedPropertyInputFingerprints'];
        if (id === 'P') delete (record as unknown as Record<string, unknown>)['maskedPropertyInputFingerprints'];
        expect(after[id], id).toEqual(record);
      }
    });

    it('a reader edited for another reason is sent the real value', async () => {
      const e = engine(LEVELS);
      await e.deploy(templateFor(producer.value));
      const p = live(e.sent.get('P')!['Value']);
      e.sent.clear();
      e.ops.length = 0;
      const result = await e.deploy(templateFor(producer.value, { extra: { Description: 'new' } }));
      expect(e.ops).not.toContain('update P');
      expect(e.sent.get('Rwhole')!['Value']).toBe(p);
      expect(e.sent.get('Rjoin')!['Value']).toBe(`x/${p}`);
      expect(e.sent.get('Chain')!['Value']).toBe(p);
      expect(leaks(e, producer.never, result)).toEqual([]);
    });

    it('a record an older cdkd wrote in the clear is repaired without an update', async () => {
      const e = engine(LEVELS);
      const template = templateFor(producer.value);
      await e.deploy(template);
      const repairedForm = structuredClone(e.state());
      const sent = Object.fromEntries([...e.sent].map(([id, props]) => [id, structuredClone(props)]));
      writeInTheClear(e, sent);
      expect(JSON.stringify(e.state())).toContain(String(sent['Rwhole']!['Value']));
      e.ops.length = 0;
      e.written.length = 0;
      H.lines.length = 0;
      const result = await e.deploy(template);
      expect(e.ops).toEqual([]);
      expect(leaks({ ...e, written: [e.written.at(-1) ?? 'none'] }, producer.never, result)).toEqual([]);
      const after = e.state();
      for (const id of Object.keys(after.resources)) {
        for (const field of ['properties', 'attributes', 'observedProperties'] as const) {
          expect(after.resources[id]![field], `${id}.${field}`).toEqual(repairedForm.resources[id]![field]);
        }
      }
      for (const id of Object.keys(after.resources)) {
        expect(after.resources[id]!.derivedSecretLeaves, id).toEqual(repairedForm.resources[id]!.derivedSecretLeaves);
      }
      expect(after.outputs).toEqual(repairedForm.outputs);
      e.ops.length = 0;
      await e.deploy(template);
      expect([...e.ops].sort()).toEqual(resent([]));
    });

    it('cdkd scrub repairs such a record', async () => {
      if (name.startsWith('noEcho')) return;
      const e = engine(LEVELS);
      const template = templateFor(producer.value);
      await e.deploy(template);
      const fixed = structuredClone(e.state());
      const sent = Object.fromEntries([...e.sent].map(([id, props]) => [id, structuredClone(props)]));
      writeInTheClear(e, sent);
      H.lines.length = 0;
      let saved: StackState | undefined;
      await scrubStack(
        { stackName: 'stack', template: structuredClone(template) } as never,
        'us-east-1',
        {
          getState: async () => ({ state: structuredClone(e.state()), etag: 'e' }),
          saveState: async (_s: string, _r: string, state: StackState) => {
            saved = structuredClone(state);
            return 'e2';
          },
          purgeNoncurrentVersions: async () => undefined,
          listStacks: async () => [],
        } as never,
        { acquireLockWithRetry: async () => undefined, releaseLock: async () => undefined } as never,
        { dryRun: false, logger: getLogger() } as never
      );
      expect(saved).toBeDefined();
      expect(leaks({ ...e, written: [JSON.stringify(saved)] }, producer.never, undefined)).toEqual([]);
      for (const id of Object.keys(fixed.resources)) {
        expect(saved!.resources[id]!.properties, id).toEqual(fixed.resources[id]!.properties);
      }
      e.mutate((state) => {
        state.resources = saved!.resources;
        state.outputs = saved!.outputs;
      });
      e.ops.length = 0;
      await e.deploy(template);
      expect(e.ops).toEqual([]);
    });

    it('cdkd import stores nothing of it', async () => {
      if (name.startsWith('noEcho')) return;
      const e = engine(LEVELS);
      const template = templateFor(producer.value);
      await e.deploy(template);
      const state = structuredClone(e.state());
      for (const [id, record] of Object.entries(state.resources)) {
        record.properties = structuredClone(template.Resources[id]!.Properties!);
        record.attributes = structuredClone(e.sent.get(id)!);
        delete record.observedProperties;
      }
      H.lines.length = 0;
      await resolveImportedProperties(state, structuredClone(template), 'us-east-1', {} as never, getLogger());
      expect(leaks({ ...e, written: [JSON.stringify(state)] }, producer.never, undefined)).toEqual([]);
    });

    it('cdkd diff reports no change, and prints nothing of it', async () => {
      const e = engine(LEVELS);
      const template = templateFor(producer.value);
      await e.deploy(template);
      const sent = Object.fromEntries([...e.sent].map(([id, props]) => [id, structuredClone(props)]));
      const diff = async (): Promise<{ changes: Map<string, ResourceChange> }> =>
        (await computeStackDiff(
          structuredClone(e.state()),
          structuredClone(template),
          'us-east-1',
          'stack',
          { getState: async () => null } as never,
          new DiffCalculator(),
          { previewMaskedInputs: true, parameters: { Np: NOECHO } } as never
        )) as never;
      H.lines.length = 0;
      const { changes } = await diff();
      expect([...changes.values()].filter((c) => c.changeType !== 'NO_CHANGE').map((c) => c.logicalId)).toEqual([]);
      expect(leaks({ ...e, written: [] }, producer.never, undefined)).toEqual([]);
      writeInTheClear(e, sent);
      H.lines.length = 0;
      await diff();
      expect(leaks({ ...e, written: [] }, producer.never, undefined)).toEqual([]);
    });

    it('the end of a chain is sent the real value while the middle stays unchanged', async () => {
      const e = engine(LEVELS);
      const template = templateFor(producer.value);
      await e.deploy(template);
      const p = live(e.sent.get('P')!['Value']);
      e.ops.length = 0;
      const edited = structuredClone(template);
      edited.Resources['Chain']!.Properties!['Description'] = 'new';
      const result = await e.deploy(edited);
      expect([...e.ops].sort()).toEqual(resent(['update Chain']));
      expect(e.sent.get('Chain')!['Value']).toBe(p);
      expect(leaks(e, producer.never, result)).toEqual([]);
    });

    it('a failed update leaves no trace of it in the journal, the records or the lines', async () => {
      const e = engine(LEVELS);
      await e.deploy(templateFor(producer.value));
      await e
        .deploy(templateFor(producer.value, { extra: { Description: 'new' }, producerExtra: { Description: 'new' } }), ['Chain'])
        .catch((error: unknown) => H.lines.push(String(error)));
      expect(e.ops).toContain('update Rwhole');
      for (const [id, props] of e.sent) {
        expect(JSON.stringify(props), id).not.toMatch(/\*\*\*|\{\{resolve|Kioq/);
      }
      expect(leaks(e, producer.never, undefined)).toEqual([]);
    });
  });
}

describe('a nested stack parameter', () => {
  for (const [name, producer] of Object.entries(PRODUCERS)) {
    if (name.startsWith('noEcho')) continue;
    it(`a child stores what it would with the property inlined: ${name}`, async () => {
      const childStates: Record<string, StackState> = {};
      const childLeaks: string[] = [];
      const childOps: string[] = [];
      for (const [variant, passed] of [
        ['read', { 'Fn::GetAtt': ['P', 'Value'] }],
        ['inlined', producer.value],
      ] as const) {
        const parent = engine([['P'], ['Child']], {
          onCreate: async (type, props) => {
            if (type !== 'AWS::CloudFormation::Stack') return;
            const bag = getCurrentResourceSecrets();
            const classes = passedParameterClassesOf(bag);
            const child = engine([['C']], {
              options: {
                parameters: props['Parameters'],
                ...(bag && carriesInheritedRedaction(bag) && { inheritedSecrets: bag }),
                inheritedReferenceProvenance: snapshotPassProvenance(bag),
                ...(classes && { passedParameterClasses: classes }),
                passedNoEchoParameters: passedNoEchoParametersOf(bag),
                parentStackInfo: { parentStack: 'stack', parentLogicalId: 'Child', parentRegion: 'us-east-1' },
              },
            });
            const childTemplate = {
              Parameters: { In: { Type: 'String' } },
              Resources: { C: parameter({ Ref: 'In' }) },
            } as never;
            await child.deploy(childTemplate);
            childStates[variant] = child.state();
            child.ops.length = 0;
            await child.deploy(childTemplate);
            childOps.push(...child.ops);
            if (variant === 'read') childLeaks.push(...leaks(child, producer.never, undefined));
          },
        });
        H.lines.length = 0;
        await parent.deploy({
          Resources: {
            P: parameter(producer.value),
            Child: {
              Type: 'AWS::CloudFormation::Stack',
              Properties: { TemplateURL: 'https://example.com/t.json', Parameters: { In: passed } },
            },
          },
        } as never);
      }
      expect(childStates['read']!.resources['C']!.properties).toEqual(
        childStates['inlined']!.resources['C']!.properties
      );
      // Two characters: under the length a value needs to be masked wherever it appears.
      if (name !== 'shortPiece') expect(childLeaks).toEqual([]);
      expect(childOps).toEqual([]);
    });
  }
});

describe('one reader alone', () => {
  for (const [name, producer] of Object.entries(PRODUCERS)) {
    if (name.startsWith('noEcho')) continue;
    for (const [shape, reader] of Object.entries(READERS)) {
      it(`${shape} of ${name}, in a resource, an output and an export name`, async () => {
        const e = engine([['P'], ['R']]);
        const template = {
          Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
          Resources: { P: parameter(producer.value), R: parameter(reader) },
          Outputs: { O: { Value: structuredClone(reader), Export: { Name: 'plain' } } },
        } as unknown as CloudFormationTemplate;
        expect(leaks(e, producer.never, await e.deploy(template))).toEqual([]);
        e.ops.length = 0;
        expect(leaks(e, producer.never, await e.deploy(template))).toEqual([]);
        expect(e.ops).toEqual([]);

        const named = engine([['P']]);
        const outcome = await named
          .deploy({
            Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
            Resources: { P: parameter(producer.value) },
            Outputs: { O: { Value: 'v', Export: { Name: structuredClone(reader) } } },
          } as never)
          .catch((error: unknown) => String(error));
        const inlined = engine([['P']]);
        const twin = await inlined
          .deploy({
            Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
            Resources: { P: parameter(producer.value) },
            Outputs: {
              O: {
                Value: 'v',
                Export: {
                  Name: JSON.parse(
                    JSON.stringify(reader).replaceAll(/\{"Fn::GetAtt":(\["P","Value"\]|"P.Value")\}/g, () =>
                      JSON.stringify(producer.value)
                    )
                  ),
                },
              },
            },
          } as never)
          .catch((error: unknown) => String(error));
        expect(leaks(named, producer.never, outcome).length > 0, String(outcome)).toBe(
          name === 'shortPiece' && leaks(inlined, producer.never, twin).length > 0
        );
      });
    }
  }
});

describe('what is not a repeated secret', () => {
  it('a public attribute that equals a secret piece stays readable', async () => {
    const e = engine([['P'], ['R']]);
    await e.deploy({
      Resources: {
        P: parameter('QZXWVUTSRP', { Description: split(TOKEN) as never }),
        R: parameter({ 'Fn::GetAtt': ['P', 'Value'] }),
      },
    } as never);
    expect(e.state().resources['P']!.properties['Value']).toBe('QZXWVUTSRP');
    expect(e.state().resources['R']!.properties['Value']).toBe('QZXWVUTSRP');
  });

  it('a public ssm reference read through an attribute stays readable in state and in the lines', async () => {
    const e = engine([['P'], ['R']]);
    const template = {
      Resources: {
        P: parameter('{{resolve:ssm:/image}}'),
        R: parameter({ 'Fn::GetAtt': ['P', 'Value'] }),
      },
    } as never;
    await e.deploy(template);
    expect(e.state().resources['R']!.properties['Value']).toBe('public-image-id');
    H.lines.length = 0;
    await e.deploy(template);
    const read = H.lines.filter((line) => line.includes('Resolved Fn::GetAtt'));
    expect(read.length).toBeGreaterThan(0);
    expect(read.every((line) => line.includes('public-image-id'))).toBe(true);
  });

  it('a masked attribute of a custom resource is still refused, not evaluated', async () => {
    const e = engine([['P'], ['R']]);
    const template = (description: string): CloudFormationTemplate =>
      ({
        Resources: {
          P: { Type: 'Custom::Thing', Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f', Value: split(TOKEN) } },
          R: parameter({ 'Fn::GetAtt': ['P', 'Value'] }, { Description: description }),
        },
      }) as never;
    await e.deploy(template('a'));
    expect(e.state().resources['P']!.attributes!['Value']).toBe('***');
    e.ops.length = 0;
    await expect(e.deploy(template('b'))).rejects.toThrow();
    expect(e.ops).not.toContain('update R');
  });

  it('a create-only property is not answered with the value of today', async () => {
    const e = engine([['P'], ['R']]);
    const template = (description: string): CloudFormationTemplate =>
      ({
        Resources: {
          P: { Type: 'AWS::SQS::Queue', Properties: { QueueName: split(TOKEN) } },
          R: parameter({ 'Fn::GetAtt': ['P', 'QueueName'] }, { Description: description }),
        },
      }) as never;
    await e.deploy(template('a'));
    e.ops.length = 0;
    H.secrets.set('s-a', 'ROTATEDXYZ-LKJHGFDSAM');
    await e.deploy(template('b')).catch(() => undefined);
    expect(JSON.stringify(e.sent.get('R'))).not.toContain('ROTATEDXYZ');
  });
});
