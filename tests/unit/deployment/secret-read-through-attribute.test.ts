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
import { runDriftForStack } from '../../../src/cli/commands/drift/detect.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { DeployEngine, type DeployResult } from '../../../src/deployment/deploy-engine.js';
import { noteChildRun } from '../../../src/provisioning/providers/nested-stack/child-deploy.js';
import {
  getCurrentNestedStackContext,
  withNestedStackContext,
  type NestedStackProviderContext,
} from '../../../src/provisioning/nested-stack-context.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { getCurrentResourceSecrets } from '../../../src/deployment/resource-secrets-scope.js';
import { passedParameterClassesOf } from '../../../src/deployment/masked-property-fingerprints.js';
import { snapshotPassProvenance } from '../../../src/deployment/secret-redaction/reference-provenance.js';
import {
  carriesInheritedRedaction,
  passedNoEchoParametersOf,
  recordSecretResolution,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { clearRecordedSecretExpressions } from '../../../src/deployment/secret-redaction/mask-only.js';
import { clearRecoverableMaskedOutputs, recoverMaskedOutput } from '../../../src/deployment/secret-redaction.js';
import { ambientCredentialConfig, credentialFingerprint } from '../../../src/utils/ambient-client-defaults.js';
import {
  evaluateRecordedSecretEcho,
  noteFreshSecretEcho,
} from '../../../src/deployment/intrinsic-resolver/getatt/secret-echo.js';
import { maskedInputWalk } from '../../../src/deployment/masked-property-fingerprints/nested-outputs.js';
import type { ResolverContext } from '../../../src/deployment/intrinsic-resolver/context.js';
import { resolveImportedProperties } from '../../../src/cli/commands/import.js';
import { scrubStack } from '../../../src/cli/commands/scrub.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import { diffTreeToJson } from '../../../src/cli/commands/diff-recursive/json.js';
import { renderDiffTree } from '../../../src/cli/commands/diff-recursive/render.js';
import { createReadOnlyAttributeHealerFactory } from '../../../src/deployment/read-only-attribute-healer.js';
import { captureObservedForImportedResources, ObservedBaselineRefusals } from '../../../src/cli/commands/import.js';
import { refreshObservedForStack } from '../../../src/cli/commands/state/refresh-observed-stack.js';
import { maskMarkedNoEchoBaseline } from '../../../src/cli/commands/drift/redaction.js';
import { getLogger } from '../../../src/utils/logger.js';
import { revertNestedChildFromJournal } from '../../../src/deployment/nested-child-journal.js';
import { replayRollback } from '../../../src/deployment/rollback-executor.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

const H = vi.hoisted(() => ({
  lines: [] as string[],
  secrets: new Map<string, string>(),
  calls: 0,
  publicValue: 'public-image-id',
  /** Undoes the refusal of a reference left in a property, as before it existed. */
  sendsReferences: false,
  /** KMS makes MACs, and `Description` is write-only, so only its MAC tells a change. */
  macs: false,
}));

vi.mock('../../../src/deployment/intrinsic-resolver/getatt/secret-echo.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/intrinsic-resolver/getatt/secret-echo.js')>();
  return {
    ...actual,
    leavesRepeatedReference: (...args: Parameters<typeof actual.leavesRepeatedReference>) =>
      !H.sendsReferences && actual.leavesRepeatedReference(...args),
  };
});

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
  const versions = new Map<string, string[]>();
  const versionOf = (id: string, value: string): string => {
    const held = versions.get(id) ?? [];
    versions.set(id, held);
    if (!held.includes(value)) held.push(value);
    return `11111111-2222-4333-8444-${String(held.indexOf(value) + 1).padStart(12, '0')}`;
  };
  const clients = {
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      config: { region: async () => 'us-east-1' },
      send: async (command: { input?: { SecretId?: string; VersionId?: string } }) => {
        H.calls += 1;
        const id = command.input?.SecretId ?? '';
        const asked = command.input?.VersionId;
        const value =
          asked === undefined ? H.secrets.get(id) : versions.get(id)?.[Number(asked.slice(-12)) - 1];
        if (value === undefined) {
          throw Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
        }
        return {
          SecretString: value,
          VersionId: versionOf(id, value),
          ARN: `arn:aws:secretsmanager:us-east-1:123456789012:secret:${id}-AbCdEf`,
        };
      },
    },
    ssm: {
      config: { region: async () => 'us-east-1' },
      send: async (command: { input?: { Name?: string } }) => ({
        Parameter:
          command.input?.Name === '/secure'
            ? { Name: '/secure', Type: 'SecureString', Value: 'QZXWVUTSRP-LKJHGFDSAM', Version: 1 }
            : { Name: command.input?.Name, Type: 'String', Value: H.publicValue, Version: 1 },
      }),
    },
  };
  return { getAwsClients: () => clients };
});
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: async (...args: Parameters<typeof actual.tryGetTopLevelWriteOnlyProperties>) =>
      H.macs ? new Set(['Description']) : actual.tryGetTopLevelWriteOnlyProperties(...args),
  };
});
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));
vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FencedKMSClient {
    async send(command: { input: { Message?: Uint8Array } }): Promise<unknown> {
      if (!H.macs || command.input.Message === undefined) {
        throw Object.assign(new Error('fenced'), { name: 'AccessDeniedException' });
      }
      const { createHmac } = await import('node:crypto');
      return {
        KeyId: 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555',
        Mac: new Uint8Array(createHmac('sha256', 'local').update(command.input.Message).digest()),
      };
    }
    destroy(): void {}
  }
  return { ...actual, KMSClient: FencedKMSClient };
});

const A = 'QZXWVUTSRP-LKJHGFDSAM';
const TOKEN = '{{resolve:secretsmanager:s-a}}';
const SECOND = '{{resolve:secretsmanager:s-b}}';
const SECURE_TOKEN = '{{resolve:ssm-secure:/secure}}';
const SHORT_TOKEN = '{{resolve:secretsmanager:s-short}}';
const NOECHO = 'NNBBVVCCXX-ZZLLKKJJHH';

beforeEach(() => {
  H.sendsReferences = false;
  H.macs = false;
  H.lines.length = 0;
  H.calls = 0;
  H.publicValue = 'public-image-id';
  H.secrets.clear();
  H.secrets.set('s-a', A);
  H.secrets.set('s-short', 'q7-Zk');
  H.secrets.set('s-b', NOECHO);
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
  secure: { value: SECURE_TOKEN, never: ['QZXWVUTSRP', 'LKJHGFDSAM'], stored: 'token' },
  securePiece: { value: split(SECURE_TOKEN), never: ['QZXWVUTSRP'], stored: 'mask' },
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
  split: { 'Fn::Select': [0, { 'Fn::Split': ['-', { 'Fn::GetAtt': ['P', 'Value'] }] }] },
  splitSub: { 'Fn::Select': [0, { 'Fn::Split': ['-', { 'Fn::Sub': '${P.Value}' }] }] },
};

interface Engine {
  deploy(template: CloudFormationTemplate, fail?: readonly string[]): Promise<unknown>;
  sent: Map<string, Record<string, unknown>>;
  ops: string[];
  written: string[];
  provider: unknown;
  backend: Record<string, unknown>;
  state: () => StackState;
  mutate: (edit: (state: StackState) => void) => void;
  configure: (options: Record<string, unknown>) => void;
}

interface EngineOptions {
  options?: Record<string, unknown>;
  exports?: Record<string, unknown>;
  noEchoOf?: (id: string) => string[];
  attributesOf?: (id: string, props: Record<string, unknown>) => Record<string, unknown>;
  idOf?: (id: string, props: Record<string, unknown>) => string;
  /** Properties AWS does not return. */
  unreadable?: readonly string[];
  /** Another stack's record, as the parent of a nested stack reads it. */
  recordOf?: (stackName: string) => StackState | null | undefined;
  onCreate?: (type: string, props: Record<string, unknown>) => Promise<void>;
  onUpdate?: (type: string, props: Record<string, unknown>, context?: Record<string, unknown>) => Promise<void>;
}

function engine(levels: string[][], given: EngineOptions = {}): Engine {
  const live = new Map<string, Record<string, unknown>>();
  const sent = new Map<string, Record<string, unknown>>();
  const ops: string[] = [];
  const written: string[] = [];
  let failing: readonly string[] = [];
  let state: StackState | null = null;
  let configured: Record<string, unknown> = {};
  const provider = {
    create: async (id: string, type: string, props: Record<string, unknown>) => {
      await given.onCreate?.(type, props);
      if (failing.includes(id)) throw new Error(`create failed: Value '${String(props['Value'])}' at 'value' is not valid`);
      ops.push(`create ${id}`);
      sent.set(id, structuredClone(props));
      const attributes = { ...structuredClone(props), ...given.attributesOf?.(id, props) };
      const physicalId = given.idOf?.(id, props) ?? `param-${id}`;
      live.set(physicalId, { ...attributes, ...structuredClone(props) });
      return { physicalId, attributes: JSON.parse(JSON.stringify(attributes)) as typeof attributes, ...(given.noEchoOf && { noEchoAttributeNames: given.noEchoOf(id) }) };
    },
    update: async (id: string, physicalId: string, type: string, props: Record<string, unknown>, _previous?: unknown, context?: Record<string, unknown>) => {
      await given.onUpdate?.(type, props, context);
      if (failing.includes(id)) {
        throw Object.assign(new Error(`update failed: Value '${String(props['Value'])}' at 'value' is not valid`), {
          name: 'ValidationException',
          $metadata: { httpStatusCode: 400 },
        });
      }
      ops.push(`update ${id}`);
      sent.set(id, structuredClone(props));
      const attributes = { ...structuredClone(props), ...given.attributesOf?.(id, props) };
      live.set(physicalId, { ...attributes, ...structuredClone(props) });
      return { physicalId, wasReplaced: false, attributes: JSON.parse(JSON.stringify(attributes)) as typeof attributes, ...(given.noEchoOf && { noEchoAttributeNames: given.noEchoOf(id) }) };
    },
    delete: async (id: string) => {
      ops.push(`delete ${id}`);
    },
    getAttribute: async (physicalId: string, _type: string, attribute: string) =>
      live.get(physicalId)?.[attribute],
    readCurrentState: async (physicalId: string, _logicalId?: string, resourceType = '') => {
      if (resourceType.startsWith('Custom::')) return undefined;
      const read = structuredClone(live.get(physicalId));
      for (const key of given.unreadable ?? []) delete read?.[key];
      return read;
    },
    import: async ({ knownPhysicalId: id }: { knownPhysicalId?: string }) =>
      id !== undefined && live.has(id)
        ? { physicalId: id, attributes: structuredClone(live.get(id)) }
        : null,
  };
  const backend = {
    getState: async (name: string) => {
      const other = given.recordOf?.(name);
      return other !== undefined ? { state: other, etag: 'e' } : { state, etag: state === null ? undefined : 'e' };
    },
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
    lookup: async (name: string) =>
      given.exports !== undefined && Object.hasOwn(given.exports, name)
        ? { value: given.exports[name], producerStack: 'producer', producerRegion: 'us-east-1' }
        : undefined,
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
        { acquireLockWithRetry: async () => true, releaseLock: async () => undefined, listRetiringExports: async () => undefined } as never,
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
          ccRouteUnavailableReason: () => undefined,
          validateResourceTypes: () => undefined,
          validateResourceProperties: () => undefined,
        } as never,
        {
          dryRun: false,
          noRollback: false,
          parameters: { Np: NOECHO },
          eventRecorder: { runId: 'run', record: (event: unknown) => written.push(`event ${JSON.stringify(event)}`) },
          ...given.options,
          ...configured,
        } as never,
        'us-east-1',
        exportIndex as never
      );
      const stackName = (configured['stackName'] as string | undefined) ?? 'stack';
      // Each command is a process of its own, and runs its nested stacks.
      if (!stackName.includes('~')) clearRecordedSecretExpressions();
      return e.deploy(stackName, structuredClone(template));
    },
    sent,
    ops,
    written,
    provider,
    backend,
    state: () => state!,
    configure: (options) => {
      configured = options;
    },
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

const EMPTY_NODE = {
  ccApiRoutes: new Map(),
  outputChanges: [],
  adoptedOrphans: [],
  blocking: [],
  unreadable: [],
  unreadableContainers: [],
  unreadableOrphans: [],
  destructiveChanges: [],
};

const live = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : JSON.stringify(value);

describe('a producer that moves', () => {
  for (const [from, to] of [
    [split(TOKEN), split(TOKEN, 1)],
    [TOKEN, split(TOKEN, 1)],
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
      expect(e.ops).toContain('update P');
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
      const stored = producer.stored === 'mask' ? '***' : name === 'secure' ? SECURE_TOKEN : TOKEN;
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
        if (name.startsWith('noEcho')) continue;
        expect(after.resources[id]!.derivedSecretLeaves, id).toEqual(repairedForm.resources[id]!.derivedSecretLeaves);
      }
      expect(after.outputs).toEqual(repairedForm.outputs);
      e.ops.length = 0;
      await e.deploy(template);
      expect([...e.ops].sort()).toEqual([]);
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
        { acquireLockWithRetry: async () => undefined, releaseLock: async () => undefined, listRetiringExports: async () => undefined } as never,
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
      const rendered = async (): Promise<string[]> => {
        for (const resource of Object.values(template.Resources)) {
          resource.Properties = { ...resource.Properties, Description: 'edited' };
        }
        const node = { displayName: 'stack', stackName: 'stack', region: 'us-east-1', children: [], ...EMPTY_NODE, ...(await diff()) } as never;
        const text: string[] = [JSON.stringify(diffTreeToJson(node))];
        renderDiffTree(node, true, (line) => text.push(line));
        expect(text.join('\n')).toContain('Rwhole');
        return text;
      };
      expect(leaks({ ...e, written: await rendered() }, producer.never, undefined)).toEqual([]);
      writeInTheClear(e, sent);
      H.lines.length = 0;
      await diff();
      expect(leaks({ ...e, written: await rendered() }, producer.never, undefined)).toEqual([]);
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
      expect([...e.ops].sort()).toEqual(name.startsWith('noEcho') ? ['update Chain', 'update Rwhole'] : ['update Chain']);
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
      const found = leaks(e, producer.never, undefined);
      if (name !== 'shortPiece') {
        expect(found).toEqual([]);
        return;
      }
      // AWS's own error text is masked by value, which starts at four characters: the same with the
      // piece written in the failing resource itself.
      H.lines.length = 0;
      const inlined = engine([['Chain']]);
      const twin = (description: string): CloudFormationTemplate =>
        stack({ Chain: parameter(producer.value, { Description: description }) });
      await inlined.deploy(twin('a'));
      await inlined.deploy(twin('b'), ['Chain']).catch((error: unknown) => H.lines.push(String(error)));
      expect(found.length).toBeGreaterThan(0);
      expect(found.every((line) => /^(written|log): .*update failed: Value '<secret>$/.test(line))).toBe(true);
      expect(leaks(inlined, producer.never, undefined).length).toBeGreaterThanOrEqual(found.length);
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
      expect(childLeaks).toEqual([]);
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

  it('a masked attribute of a custom resource is named, not evaluated', async () => {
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
    H.lines.length = 0;
    await e.deploy(template('b'));
    expect(H.lines.join('\n')).toContain('R: Value was not sent: cdkd cannot read P.Value again');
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

/** Resources and outputs of `resources`, over the parameters and conditions the cases name. */
const stack = (resources: Record<string, unknown>, outputs: Record<string, unknown> = {}): CloudFormationTemplate =>
  ({
    Parameters: {
      Np: { Type: 'String', NoEcho: true },
      Attr: { Type: 'String', Default: 'Value' },
    },
    Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] }, No: { 'Fn::Equals': ['a', 'b'] } },
    Resources: resources,
    Outputs: outputs,
  }) as never;
const attr = (id: string, name = 'Value'): unknown => ({ 'Fn::GetAtt': [id, name] });

describe('a producer property that only names a secret and holds public text', () => {
  const PUBLIC: Record<string, unknown> = {
    untakenBranch: { 'Fn::If': ['No', TOKEN, 'dev-public'] },
    unselectedReference: { 'Fn::Select': [1, [TOKEN, 'dev-public']] },
    unselectedNoEcho: { 'Fn::Select': [1, [{ Ref: 'Np' }, 'dev-public']] },
  };
  for (const [name, value] of Object.entries(PUBLIC)) {
    for (const forgotten of [false, true]) {
      it(`${name} stays readable in every reader, attribute recorded: ${!forgotten}`, async () => {
        const e = engine([['P'], ['R', 'J'], ['Chain']]);
        const template = (description: string): CloudFormationTemplate =>
          stack(
            {
              P: parameter(value),
              R: parameter(attr('P'), { Description: description }),
              J: parameter({ 'Fn::Sub': 'x/${P.Value}/y' }, { Description: description }),
              Chain: parameter(attr('R'), { Description: description }),
            },
            { O: { Value: attr('Chain'), Export: { Name: { 'Fn::Sub': 'e-${P.Value}' } } } }
          );
        for (const description of ['a', 'a', 'b']) {
          if (forgotten && e.written.length > 0) {
            e.mutate((state) => {
              for (const record of Object.values(state.resources)) record.attributes = {};
            });
          }
          await e.deploy(template(description));
          const { resources, outputs } = e.state();
          expect(resources['R']!.properties['Value']).toBe('dev-public');
          expect(resources['J']!.properties['Value']).toBe('x/dev-public/y');
          expect(resources['Chain']!.properties['Value']).toBe('dev-public');
          expect((outputs as Record<string, unknown>)['O']).toBe('dev-public');
          expect((outputs as Record<string, unknown>)['e-dev-public']).toBe('dev-public');
        }
      });
    }
  }

  it('a public element selected beside a repeated secret stays readable', async () => {
    for (const secret of [TOKEN, split(TOKEN)]) {
      const e = engine([['P'], ['R']]);
      const picked = { 'Fn::Select': [0, ['dev-public', attr('P')]] };
      const template = stack({ P: parameter(secret), R: parameter(picked) }, { O: { Value: picked } });
      for (let i = 0; i < 2; i++) {
        await e.deploy(template);
        expect(e.state().resources['R']!.properties['Value']).toBe('dev-public');
        expect((e.state().outputs as Record<string, unknown>)['O']).toBe('dev-public');
      }
    }
  });
});

for (const recorded of [true, false]) {
  for (const existing of [true, false]) {
    it(`a reader stores its producer's spelling beside another one, attribute recorded ${recorded}, stack exists ${existing}`, async () => {
      H.secrets.set('s-colon', JSON.stringify({ token: 'QZXWVUTSRP:LKJHGFDSAM' }));
      const short = '{{resolve:secretsmanager:s-colon:SecretString:token}}';
      const long = '{{resolve:secretsmanager:s-colon:SecretString:token::}}';
      const e = engine([['P', 'Q', 'Other'], ['R', 'S', 'T']], {
        attributesOf: (id) => (id === 'P' || id === 'Q') && !recorded ? { Value: undefined } : {},
      });
      const piece = { 'Fn::Select': [1, { 'Fn::Split': [':', long] }] };
      const template = (readers: boolean): CloudFormationTemplate =>
        stack(
          {
            Other: parameter('x'),
            ...(readers && {
              P: parameter(short),
              Q: parameter(piece),
              R: parameter(attr('P')),
              S: parameter(attr('Q')),
              T: parameter(attr('P'), { Description: attr('Q') as never }),
            }),
          },
          {
            Before: { Value: attr('Other') },
            ...(readers && { O: { Value: attr('P') }, OS: { Value: { 'Fn::Sub': 'x/${P.Value}' } }, OQ: { Value: attr('Q') } }),
          }
        );
      if (existing) await e.deploy(template(false));
      for (let i = 0; i < 2; i++) {
        e.ops.length = 0;
        await e.deploy(template(true));
        const { resources, outputs } = e.state();
        expect(['P', 'R', 'T'].map((id) => resources[id]!.properties['Value'])).toEqual([short, short, short]);
        expect(outputs).toEqual({ Before: 'x', O: short, OS: `x/${short}`, OQ: '***' });
      }
      expect(e.ops).toEqual([]);
    });
  }
}

describe('an attribute under another name than the property it holds', () => {
  const attributesOf = (id: string, props: Record<string, unknown>): Record<string, unknown> =>
    id === 'P'
      ? { Alias: props['Value'], Composed: `arn:aws:x:us-east-1:123456789012:t/${String(props['Value'])}` }
      : {};
  for (const [name, stored] of [
    ['Alias', TOKEN],
    ['Composed', `arn:aws:x:us-east-1:123456789012:t/${TOKEN}`],
  ] as const) {
    it(`${name} of a whole secret is stored as the reference`, async () => {
      const e = engine([['P'], ['R', 'J']], { attributesOf });
      const template = stack(
        {
          P: parameter(TOKEN),
          R: parameter(attr('P', name)),
          J: parameter({ 'Fn::Sub': `x/\${P.${name}}/y` }),
        },
        { O: { Value: attr('P', name) } }
      );
      const first = await e.deploy(template);
      const held = name === 'Alias' ? A : `arn:aws:x:us-east-1:123456789012:t/${A}`;
      expect(e.sent.get('R')!['Value']).toBe(held);
      expect(e.sent.get('J')!['Value']).toBe(`x/${held}/y`);
      expect(e.state().resources['R']!.properties['Value']).toBe(stored);
      expect((e.state().outputs as Record<string, unknown>)['O']).toBe(stored);
      expect(leaks(e, ['QZXWVUTSRP', 'LKJHGFDSAM'], first)).toEqual([]);
      e.ops.length = 0;
      await e.deploy(template);
      expect(e.ops).toEqual([]);
    });
  }
});

it('a repaired leaf does not mark a changed sibling leaf as sent', async () => {
  const e = engine([['P'], ['R']]);
  const template = (piece: number): CloudFormationTemplate =>
    stack({
      P: parameter(split(TOKEN)),
      R: {
        Type: 'AWS::Lambda::Function',
        Properties: { Environment: { Variables: { A: attr('P'), B: split(TOKEN, piece) } } },
      },
    });
  await e.deploy(template(0));
  e.mutate((state) => {
    const variables = (state.resources['R']!.properties['Environment'] as { Variables: Record<string, unknown> })
      .Variables;
    variables['A'] = 'QZXWVUTSRP';
  });
  await e.deploy(template(1), ['R']).catch(() => undefined);
  e.ops.length = 0;
  await e.deploy(template(1));
  expect(e.ops).toEqual(['update R']);
  expect(e.sent.get('R')).toEqual({ Environment: { Variables: { A: 'QZXWVUTSRP', B: 'LKJHGFDSAM' } } });
});

describe('a create-only name after a rotation', () => {
  for (const [name, value, next, old] of [
    ['a piece the old name contains', split(TOKEN), 'QZXWV-x', 'QZXWVUTSRP'],
    ['a whole secret', TOKEN, 'ROTATEDXYZ-LKJHGFDSAM', A],
  ] as const) {
    it(`is not answered from today's value, nor sent as a reference: ${name}`, async () => {
      const e = engine([['P'], ['R']], {
        idOf: (id, props) =>
          id === 'P'
            ? `https://sqs.us-east-1.amazonaws.com/123456789012/${String(props['QueueName'])}`
            : `param-${id}`,
      });
      const template = (description: string): CloudFormationTemplate =>
        stack({
          P: { Type: 'AWS::SQS::Queue', Properties: { QueueName: value } },
          R: parameter(attr('P', 'QueueName'), { Description: description }),
        });
      await e.deploy(template('a'));
      e.sent.clear();
      H.secrets.set('s-a', next);
      const outcome = await e.deploy(template('b')).catch((error: unknown) => String(error));
      const sent = e.sent.get('R')?.['Value'];
      expect([undefined, old], String(outcome)).toContain(sent);
    });
  }
});

it('an attribute named by a parameter reaches the fingerprint of its reader', async () => {
  const e = engine([['P'], ['R']]);
  const template = (piece: number): CloudFormationTemplate =>
    stack({
      P: parameter(split(TOKEN, piece)),
      R: parameter({ 'Fn::GetAtt': ['P', { Ref: 'Attr' }] }),
    });
  await e.deploy(template(0));
  e.ops.length = 0;
  await e.deploy(template(1));
  expect(e.sent.get('R')!['Value']).toBe('LKJHGFDSAM');
  expect(e.state().resources['R']!.properties['Value']).toBe('***');
});

for (const [name, config] of Object.entries({
  object: { Secret: split(TOKEN), Whole: TOKEN },
  branch: { 'Fn::If': ['Yes', { Secret: split(TOKEN), Whole: TOKEN }, { Secret: 'z', Whole: 'z' }] },
})) {
  it(`a path inside a property given as ${name} is masked`, async () => {
    const e = engine([['P'], ['R', 'W']]);
    const template = (description: string): CloudFormationTemplate =>
      stack(
        {
          P: parameter('plain', { Config: config }),
          R: parameter(attr('P', 'Config.Secret'), { Description: description }),
          W: parameter(attr('P', 'Config.Whole'), { Description: description }),
        },
        { O: { Value: attr('P', 'Config.Secret') } }
      );
    const first = await e.deploy(template('a'));
    expect(e.sent.get('R')!['Value']).toBe('QZXWVUTSRP');
    expect(leaks(e, ['QZXWVUTSRP', 'LKJHGFDSAM'], first)).toEqual([]);
    for (const forgotten of [false, true]) {
      if (forgotten) {
        e.mutate((s) => {
          s.resources['P']!.attributes = {};
        });
      }
      e.ops.length = 0;
      const again = await e.deploy(template('a'));
      expect(e.ops).toEqual([]);
      expect(leaks(e, ['QZXWVUTSRP', 'LKJHGFDSAM'], again)).toEqual([]);
    }
    const edited = await e.deploy(template('b')).catch((error: unknown) => String(error));
    expect(JSON.stringify([...e.sent])).not.toMatch(/\*\*\*|\{\{resolve/);
    expect(leaks(e, ['QZXWVUTSRP', 'LKJHGFDSAM'], edited)).toEqual([]);
  });
}

describe('the rollback of a reader that succeeded', () => {
  for (const [name, value] of Object.entries({ whole: TOKEN, piece: split(TOKEN) })) {
    for (const older of [false, true]) {
      it(`sends the value back and leaks nothing: ${name}, record of an older cdkd ${older}`, async () => {
        const e = engine([['P'], ['R'], ['Z']]);
        const template = (description: string, last: string): CloudFormationTemplate =>
          stack({
            P: parameter(value),
            R: parameter(attr('P'), { Description: description }),
            Z: parameter(last),
          });
        await e.deploy(template('a', 'z1'));
        const before = structuredClone(e.sent.get('R')!);
        if (older) writeInTheClear(e, { R: before, Z: e.sent.get('Z')! });
        e.ops.length = 0;
        e.written.length = 0;
        H.lines.length = 0;
        const outcome = await e.deploy(template('b', 'z2'), ['Z']).catch((error: unknown) => String(error));
        expect(e.ops).toEqual(['update R', 'update R']);
        expect(e.sent.get('R')).toEqual(before);
        expect(leaks(e, ['QZXWVUTSRP', 'LKJHGFDSAM'], outcome)).toEqual([]);
        await e.deploy(template('a', 'z1'));
        expect(e.sent.get('R')).toEqual(before);
        e.ops.length = 0;
        await e.deploy(template('a', 'z1'));
        expect(e.ops).toEqual([]);
      });
    }
  }
});

for (const [name, value] of Object.entries({ noEcho: { Ref: 'Np' }, noEchoPiece: split({ Ref: 'Np' }, 1) })) {
  it(`a new NoEcho value reaches a reader that cuts a piece of it: ${name}`, async () => {
    const options = { parameters: { Np: NOECHO } };
    const e = engine([['P'], ['R', 'W']], { options });
    const template = stack({ P: parameter(value), R: parameter(split(attr('P'))), W: parameter(attr('P')) });
    await e.deploy(template);
    expect(leaks(e, ['NNBBVVCCXX', 'ZZLLKKJJHH'], undefined)).toEqual([]);
    options.parameters = { Np: 'RRTTYYUUII-OOPPAASSDD' };
    await e.deploy(template);
    const held = live(e.sent.get('P')!['Value']);
    expect(held).toMatch(/OOPPAASSDD$/);
    expect(e.sent.get('W')!['Value']).toBe(held);
    expect(e.sent.get('R')!['Value']).toBe(held.split('-')[0]);
    expect(leaks(e, ['NNBBVVCCXX', 'ZZLLKKJJHH', 'RRTTYYUUII', 'OOPPAASSDD'], undefined)).toEqual([]);
  });
}

describe('a reader in another stack', () => {
  for (const [name, producer] of Object.entries(PRODUCERS)) {
    it(`an importer of an output that reads ${name} stores no value of it`, async () => {
      const e = engine([['P']]);
      const exported = await e.deploy(
        stack({ P: parameter(producer.value) }, { O: { Value: attr('P'), Export: { Name: 'shared' } } })
      );
      expect(leaks(e, producer.never, exported)).toEqual([]);
      const held = (e.state().outputs as Record<string, unknown>)['shared'];
      const consumer = engine([['C']], { exports: { shared: held } });
      const outcome = await consumer
        .deploy(stack({ C: parameter({ 'Fn::ImportValue': 'shared' }) }))
        .catch((error: unknown) => String(error));
      const sent = consumer.sent.get('C')?.['Value'];
      if (producer.stored === 'mask') expect(sent, String(outcome)).toBeUndefined();
      else expect(sent, String(outcome)).toBe(A);
      expect(leaks(consumer, producer.never, outcome)).toEqual([]);
    });

    it(`a parent that reads a nested output of ${name} stores no value of it`, async () => {
      if (name.startsWith('noEcho')) return;
      const childOutput: Record<string, unknown> = {};
      const parent = engine([['Child'], ['R']], {
        attributesOf: (id) => (id === 'Child' ? childOutput : {}),
        onCreate: async (type) => {
          if (type !== 'AWS::CloudFormation::Stack') return;
          const child = engine([['P']]);
          await child.deploy(stack({ P: parameter(producer.value) }, { Out: { Value: attr('P') } }));
          expect(leaks(child, producer.never, undefined)).toEqual([]);
          childOutput['Outputs.Out'] = (child.state().outputs as Record<string, unknown>)['Out'];
        },
      });
      const outcome = await parent
        .deploy(
          stack({
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'https://example.com/t.json' } },
            R: parameter(attr('Child', 'Outputs.Out')),
          })
        )
        .catch((error: unknown) => String(error));
      const sent = parent.sent.get('R')?.['Value'];
      if (producer.stored === 'mask') expect(sent, String(outcome)).toBeUndefined();
      else expect(sent, String(outcome)).toBe(A);
      expect(leaks(parent, producer.never, outcome)).toEqual([]);
    });
  }
});

const diffOf = async (
  e: Engine,
  template: CloudFormationTemplate,
  parameters: Record<string, string> = { Np: NOECHO },
  attributeHealer?: unknown
): Promise<{ changes: Map<string, ResourceChange> }> =>
  (await computeStackDiff(
    structuredClone(e.state()),
    structuredClone(template),
    'us-east-1',
    'stack',
    { getState: async () => null } as never,
    new DiffCalculator(),
    { previewMaskedInputs: true, parameters, ...(attributeHealer !== undefined && { attributeHealer }) } as never
  )) as never;

it('cdkd diff hides plain text in an old record where it holds no secret to mask by', async () => {
  const e = engine([['R']]);
  const template = {
    Resources: { R: parameter(TOKEN) },
    Outputs: { OR: { Value: attr('R'), Export: { Name: 'export-R' } } },
  } as unknown as CloudFormationTemplate;
  await e.deploy(template);
  writeInTheClear(e, { R: e.sent.get('R')!, RR: e.sent.get('R')! });
  expect(e.state().outputs['OR']).toBe(A);
  const node = { displayName: 'stack', stackName: 'stack', region: 'us-east-1', children: [], ...EMPTY_NODE, ...(await diffOf(e, template, {})) } as never;
  const text: string[] = [JSON.stringify(diffTreeToJson(node))];
  renderDiffTree(node, true, (line) => text.push(line));
  expect(text.join('\n')).toContain(TOKEN);
  expect(text.join('\n')).not.toMatch(/QZXWVUTSRP|LKJHGFDSAM/);
});

describe('a record stamped before a reader followed the attribute', () => {
  const OLD =
    'inputs-sha256:928203ae3f09b205cadb73e0088e79a285235173a1d8b12362793a319d6600b5' +
    '+sha256:45e561c98379ff258fb3b53e3863df04d32f2d5816c0072f38cac3d48c63ed2c';
  for (const [name, held, moved] of [
    ['whole', TOKEN, split(TOKEN, 1)],
    ['piece', split(TOKEN), split(TOKEN, 1)],
  ] as const) {
    const templateOf = (value: unknown): CloudFormationTemplate =>
      stack({
        P: parameter(value),
        R: parameter({ 'Fn::Base64': { 'Fn::Join': ['/', [TOKEN, attr('P')]] } }),
      });
    const upgraded = async (): Promise<{ e: Engine; now: unknown }> => {
      const e = engine([['P'], ['R']]);
      await e.deploy(templateOf(held));
      const inputs = (e.state().resources['R'] as unknown as Record<string, Record<string, string>>)[
        'maskedPropertyInputFingerprints'
      ]!;
      expect(inputs['Value']).not.toBe(OLD);
      e.mutate((state) => {
        (state.resources['R'] as unknown as Record<string, unknown>)['maskedPropertyInputFingerprints'] = {
          Value: OLD,
        };
      });
      e.ops.length = 0;
      return { e, now: inputs['Value'] };
    };
    const stamped = (e: Engine): unknown =>
      (e.state().resources['R'] as unknown as Record<string, Record<string, string>>)[
        'maskedPropertyInputFingerprints'
      ]!['Value'];

    it(`${name}: an unchanged deploy sends nothing and stamps today's form`, async () => {
      const { e, now } = await upgraded();
      await e.deploy(templateOf(held));
      expect(e.ops).toEqual([]);
      expect(stamped(e)).toBe(now);
    });

    it(`${name}: cdkd diff reports no change over it`, async () => {
      const { e } = await upgraded();
      const { changes } = await diffOf(e, templateOf(held));
      expect([...changes.values()].filter((c) => c.changeType !== 'NO_CHANGE')).toEqual([]);
    });

    it(`${name}: a producer that moves on the first deploy reaches the reader`, async () => {
      const { e } = await upgraded();
      const { changes } = await diffOf(e, templateOf(moved));
      expect(changes.get('R')!.changeType).toBe('UPDATE');
      await e.deploy(templateOf(moved));
      expect(e.ops).toEqual(['update P', 'update R']);
      expect(e.sent.get('R')!['Value']).toBe(Buffer.from(`${A}/LKJHGFDSAM`).toString('base64'));
      e.ops.length = 0;
      await e.deploy(templateOf(moved));
      expect(e.ops).toEqual([]);
    });

    it(`${name}: and does so on the next deploy where the reader failed`, async () => {
      const { e } = await upgraded();
      await e.deploy(templateOf(moved), ['R']).catch(() => undefined);
      await e.deploy(templateOf(moved));
      expect(e.ops.at(-1)).toBe('update R');
      expect(e.sent.get('R')!['Value']).toBe(Buffer.from(`${A}/LKJHGFDSAM`).toString('base64'));
    });

    it(`${name}: a producer edited elsewhere does not send the reader`, async () => {
      const { e, now } = await upgraded();
      const edited = templateOf(held);
      edited.Resources['P']!.Properties!['Description'] = 'new';
      await e.deploy(edited);
      expect(e.ops).toEqual(['update P']);
      expect(stamped(e)).toBe(now);
    });

    it(`${name}: the deploy after it still sends a moved producer to the reader`, async () => {
      const { e } = await upgraded();
      await e.deploy(templateOf(held));
      await e.deploy(templateOf(moved));
      expect(e.ops).toEqual(['update P', 'update R']);
    });
  }
});

describe('cdkd diff over a fingerprint of an older cdkd', () => {
  const SHAPES: Record<string, unknown> = {
    whole: attr('P'),
    join: { 'Fn::Join': ['-', ['app', attr('P')]] },
    base64: { 'Fn::Base64': attr('P') },
    split: split(attr('P')),
    sub: { 'Fn::Sub': 'x/${P.Value}' },
  };
  for (const [name, reader] of Object.entries(SHAPES)) {
    it(`${name}: reports no change for an unchanged template`, async () => {
      const e = engine([['P'], ['R']]);
      const template = stack({ P: parameter(split(TOKEN)), R: parameter(reader) });
      await e.deploy(template);
      const walked = await maskedInputWalk(reader, {
        template,
        parameterInput: () => ({ kind: 'unknown' }),
        resolve: async () => ({ value: '***' }),
      });
      expect(walked?.legacy).toBeDefined();
      e.mutate((state) => {
        (state.resources['R'] as unknown as Record<string, unknown>)['maskedPropertyInputFingerprints'] = {
          Value: walked!.legacy,
        };
      });
      const { changes } = await diffOf(e, template);
      expect([...changes.values()].filter((c) => c.changeType !== 'NO_CHANGE')).toEqual([]);
    });
  }
});

describe('what a reader takes beside the value itself', () => {
  it('an output carries the provenance the reference has where it is written directly', async () => {
    const e = engine([['P']]);
    await e.deploy(stack({ P: parameter(TOKEN) }, { O: { Value: attr('P') }, D: { Value: TOKEN } }));
    const provenance = (e.state() as unknown as Record<string, Record<string, unknown>>)['outputReferenceProvenance']!;
    expect(provenance['D']).toEqual({ [TOKEN]: { region: 'us-east-1' } });
    expect(provenance['O']).toEqual(provenance['D']);
  });

  it('and still does where only another resource changed', async () => {
    const e = engine([['P', 'X']], { attributesOf: (id) => (id === 'P' ? { Value: undefined } : {}) });
    const templateOf = (x: string): CloudFormationTemplate =>
      stack({ P: parameter(TOKEN), X: parameter(x) }, { O: { Value: attr('P') } });
    await e.deploy(templateOf('a'));
    await e.deploy(templateOf('b'));
    const state = e.state() as unknown as Record<string, Record<string, unknown>>;
    expect(state['outputs']!['O']).toBe(TOKEN);
    expect(state['outputReferenceProvenance']!['O']).toEqual({ [TOKEN]: { region: 'us-east-1' } });
  });

  it('a secret equal to a word every ARN holds does not hide an ARN', async () => {
    H.secrets.set('s-region', 'us-east-1');
    const Arn = 'arn:aws:ssm:us-east-1:123456789012:parameter/p';
    const e = engine([['P'], ['R']], { attributesOf: (id) => (id === 'P' ? { Arn } : {}) });
    await e.deploy(stack({ P: parameter('{{resolve:secretsmanager:s-region}}'), R: parameter(attr('P', 'Arn')) }));
    expect(e.state().resources['R']!.properties['Value']).toBe(Arn);
  });

  it('a reader keeps the reference it spells itself for the same value', async () => {
    H.secrets.set('s-same', A);
    const own = '{{resolve:secretsmanager:s-same}}';
    const e = engine([['P'], ['R']], {
      attributesOf: (id, props) => (id === 'P' ? { Alias: props['Value'] } : {}),
    });
    const template = stack({
      P: parameter(TOKEN),
      R: parameter(own, { Description: attr('P', 'Alias') }),
    });
    await e.deploy(template);
    expect(e.state().resources['R']!.properties).toMatchObject({ Value: own, Description: TOKEN });
    e.ops.length = 0;
    await e.deploy(template);
    expect(e.ops).toEqual([]);
    expect(leaks(e, ['QZXWVUTSRP'], undefined)).toEqual([]);
  });

  it('a live attribute whose property names a secret without holding it stays readable', async () => {
    const e = engine([['P'], ['R']], {
      attributesOf: (id) => (id === 'P' ? { Value: undefined } : {}),
    });
    const templateOf = (description: string): CloudFormationTemplate =>
      stack({
        P: parameter({ 'Fn::Sub': ['dev-public', { Unused: TOKEN }] }),
        R: parameter(attr('P'), { Description: description }),
      });
    await e.deploy(templateOf('a'));
    await e.deploy(templateOf('b'));
    expect(e.sent.get('R')!['Value']).toBe('dev-public');
    expect(e.state().resources['R']!.properties['Value']).toBe('dev-public');
  });

  it('a producer moved to a piece of its secret is updated before its reader', async () => {
    const e = engine([['P'], ['R']]);
    await e.deploy(stack({ P: parameter(TOKEN), R: parameter(attr('P')) }));
    e.ops.length = 0;
    await e.deploy(stack({ P: parameter(split(TOKEN)), R: parameter(attr('P'), { Description: 'b' }) }));
    expect(e.ops).toEqual(['update P', 'update R']);
    expect(e.sent.get('R')!['Value']).toBe('QZXWVUTSRP');
  });

  it('a create-only credential is never evaluated from a property of its name', async () => {
    const read = (type: string): Promise<unknown> =>
      new IntrinsicFunctionResolver('us-east-1')
        .resolve(attr('K', 'SecretAccessKey'), {
          template: { Resources: { K: { Type: type, Properties: { SecretAccessKey: split(TOKEN) } } } },
          resources: {
            K: {
              physicalId: 'AKIDEXAMPLE',
              resourceType: type,
              properties: { SecretAccessKey: '***' },
              attributes: { SecretAccessKey: '***' },
            },
          },
          recordedSecretValues: new Map(),
          redactedAttributeReads: [],
        } as never)
        .catch((error: unknown) => String(error));
    expect(await read('AWS::SSM::Parameter')).toBe('QZXWVUTSRP');
    expect(await read('AWS::IAM::AccessKey')).toBe('***');
  });

  it('a property built from a read that holds the mask is not evaluated', async () => {
    const e = engine([['C'], ['P'], ['R']], {
      attributesOf: (id) => (id === 'C' ? { Token: 'HANDLERSECRET' } : {}),
    });
    const templateOf = (description: string): CloudFormationTemplate =>
      stack({
        C: { Type: 'Custom::Token', Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h' } },
        P: parameter({ 'Fn::Join': ['-', [split(TOKEN), attr('C', 'Token')]] }),
        R: parameter(attr('P'), { Description: description }),
      });
    await e.deploy(templateOf('a'));
    e.mutate((state) => {
      (state.resources['C']!.attributes as Record<string, unknown>)['Token'] = '***';
      (state.resources['C'] as unknown as Record<string, unknown>)['noEchoAttributeNames'] = ['Token'];
    });
    e.sent.delete('R');
    const outcome = await e.deploy(templateOf('b')).catch((error: unknown) => String(error));
    expect(String(e.sent.get('R')?.['Value']), JSON.stringify(outcome)).not.toContain('***');
  });

  const PASSED: [string, unknown, string][] = [
    ['a whole secret', TOKEN, A],
    ['a piece of one', split(TOKEN), 'QZXWVUTSRP'],
    ['a short piece of one', split(SHORT_TOKEN, 1), 'Zk'],
    ['a joined piece', { 'Fn::Join': ['/', ['x', split(TOKEN)]] }, 'x/QZXWVUTSRP'],
    ['an encoded secret', { 'Fn::Base64': TOKEN }, Buffer.from(A).toString('base64')],
    ['a NoEcho parameter', { Ref: 'Np' }, NOECHO],
  ];
  it.each(
    PASSED.flatMap((row) => [true, false].map((recorded) => [...row, recorded] as const))
  )('a child stack evaluates a property over a parameter its parent filled from %s', async (_name, passed, real, recorded) => {
    const values: unknown[] = [];
    const parentTemplate = (description: string): CloudFormationTemplate =>
      stack({
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'https://example.com/t.json', Parameters: { In: passed }, Tags: [{ Key: 'd', Value: description }] },
        },
      });
    let child: Engine | undefined;
    const run = async (_type: string, props: Record<string, unknown>): Promise<void> => {
      const bag = getCurrentResourceSecrets();
      child ??= engine([['P'], ['R']], {
        attributesOf: (id) => (id === 'P' && !recorded ? { Value: undefined } : {}),
      });
      const description = JSON.stringify(props['Tags'] ?? null);
      child.configure({
        parameters: props['Parameters'],
        ...(bag && carriesInheritedRedaction(bag) && { inheritedSecrets: bag }),
        inheritedReferenceProvenance: snapshotPassProvenance(bag),
        passedNoEchoParameters: passedNoEchoParametersOf(bag),
        parentStackInfo: { parentStack: 'stack', parentLogicalId: 'Child', parentRegion: 'us-east-1' },
      });
      await child.deploy({
        Parameters: { In: { Type: 'String' } },
        Resources: { P: parameter({ Ref: 'In' }), R: parameter(attr('P'), { Description: description }) },
      } as never);
      values.push(child.sent.get('R')!['Value']);
      const { P, R } = child.state().resources;
      expect(R!.properties['Value']).toBe(P!.properties['Value']);
      expect(leaks(child, ['QZXWVUTSRP', 'LKJHGFDSAM', 'NNBBVVCCXX'], undefined)).toEqual([]);
    };
    const parent = engine([['Child']], { onCreate: run, onUpdate: run });
    await parent.deploy(parentTemplate('a'));
    child!.ops.length = 0;
    await parent.deploy(parentTemplate('b'));
    expect(child!.ops).toEqual(['update R']);
    expect(values).toEqual([real, real]);
  });
});

describe('a reader that joins a repeated secret to other text', () => {
  const NOTICE = 'cannot be proven unchanged';
  const notices = (id: string): string[] => H.lines.filter((l) => l.startsWith(id) && l.includes(NOTICE));
  const JOINS: Record<string, unknown> = {
    join: { 'Fn::Join': ['-', ['app', attr('P')]] },
    sub: { 'Fn::Sub': 'app/${P.Value}' },
    subVariable: { 'Fn::Sub': ['app/${V}', { V: attr('P') }] },
    encoded: { 'Fn::Base64': { 'Fn::Join': ['-', ['app', attr('P')]] } },
    besideReference: { 'Fn::Join': ['-', [TOKEN, attr('P')]] },
    besidePublicReference: { 'Fn::Join': ['-', ['{{resolve:ssm:/public}}', attr('P')]] },
    besideParameters: { 'Fn::Sub': '${Attr}/${P.Value}/${AWS::Region}' },
    cut: { 'Fn::Select': [0, { 'Fn::Split': ['/', { 'Fn::Sub': '${P.Value}/x' }] }] },
    map: { a: { 'Fn::Join': ['-', ['app', attr('P')]] }, b: 'x', c: attr('P', 'Type') },
    list: [{ 'Fn::Sub': 'app/${P.Value}' }, 'x', { 'Fn::Sub': '${P.Type}' }],
  };

  for (const [name, producer] of Object.entries(PRODUCERS)) {
    if (producer.stored !== 'mask' || name.startsWith('noEcho')) continue;
    for (const [shape, reader] of Object.entries(JOINS)) {
      it(`${name} / ${shape}: an unchanged redeploy sends nothing and reports nothing`, async () => {
        const e = engine([['P'], ['R']]);
        const template = stack({ P: parameter(producer.value), R: parameter(reader) });
        await e.deploy(template);
        H.lines.length = 0;
        e.ops.length = 0;
        await e.deploy(template);
        expect(e.ops).toEqual([]);
        expect(notices('R')).toEqual([]);
      });
    }
  }

  const PUBLIC_PARTS: Record<string, unknown> = {
    literal: '{{resolve:ssm:/image}}',
    sub: { 'Fn::Sub': '{{resolve:ssm:/image/${AWS::Region}}}' },
    joined: { 'Fn::Join': ['', ['{{resolve:ssm:', '/image', '}}']] },
  };
  for (const [shape, part] of Object.entries(PUBLIC_PARTS)) {
    const template = stack({
      P: parameter({ 'Fn::Join': ['-', [part, split(TOKEN)]] }),
      R: parameter(JOINS['join']),
    });

    it(`${shape}: a public reference in the producer that moved reaches the reader once`, async () => {
      const e = engine([['P'], ['R']]);
      await e.deploy(template);
      H.publicValue = 'moved-image-id';
      e.ops.length = 0;
      await e.deploy(template);
      expect(e.ops).toEqual(['update P', 'update R']);
      expect(e.sent.get('R')!['Value']).toBe('app-moved-image-id-QZXWVUTSRP');
      e.ops.length = 0;
      H.lines.length = 0;
      await e.deploy(template);
      expect(e.ops).toEqual([]);
      expect(notices('R')).toEqual([]);
      expect(leaks(e, ['QZXWVUTSRP'], undefined)).toEqual([]);
    });

    it(`${shape}: a reader that failed after its producer moved is sent on the next deploy`, async () => {
      const e = engine([['P'], ['R']], { options: { noRollback: true } });
      await e.deploy(template);
      H.publicValue = 'moved-image-id';
      await e.deploy(template, ['R']).catch(() => undefined);
      e.ops.length = 0;
      await e.deploy(template);
      expect(e.ops).toEqual(['update R']);
      expect(e.sent.get('R')!['Value']).toBe('app-moved-image-id-QZXWVUTSRP');
    });
  }
});

describe('a recorded reference inside an attribute no property names', () => {
  const attributesOf = (id: string, props: Record<string, unknown>): Record<string, unknown> =>
    id === 'P' ? { Arn: `arn:aws:ssm:us-east-1:123456789012:parameter/${String(props['Value'])}` } : {};
  const template = (description: string): CloudFormationTemplate => {
    const reader = parameter(attr('P', 'Arn')) as { Properties: Record<string, unknown> };
    reader.Properties['Description'] = description;
    return stack({ P: parameter(TOKEN), R: reader });
  };

  it('an edited reader is named, not sent the text of the reference', async () => {
    const e = engine([['P'], ['R']], { attributesOf });
    await e.deploy(template('a'));
    expect(e.state().resources['P']!.attributes!['Arn']).toContain(TOKEN);
    e.ops.length = 0;
    H.lines.length = 0;
    await e.deploy(template('b'));
    expect(H.lines.join('\n')).toContain('R: Value was not sent: cdkd cannot read P.Arn again');
    expect(H.lines.join('\n')).toContain('No other change of R was sent either');
    expect(e.ops).toEqual([]);
    expect(leaks(e, ['QZXWVUTSRP'], undefined)).toEqual([]);
  });

  it('an edited reader gets the real value where the physical id proves it', async () => {
    const e = engine([['P'], ['R']], { attributesOf, idOf: (id) => (id === 'P' ? `/${A}` : id) });
    await e.deploy(template('a'));
    e.ops.length = 0;
    await e.deploy(template('b'));
    expect(e.ops).toEqual(['update R']);
    expect(e.sent.get('R')!['Value']).toBe(`arn:aws:ssm:us-east-1:123456789012:parameter/${A}`);
  });

  const Arn = attr('P', 'Arn');
  const joined = { 'Fn::Join': ['', ['c=', Arn, ';']] };
  const pieceOf = (i: number, delimiter = '-'): unknown => ({ 'Fn::Select': [i, { 'Fn::Split': [delimiter, Arn] }] });
  const cut = pieceOf(2);
  const EMBEDDED: Record<string, unknown> = {
    bare: Arn,
    sub: { 'Fn::Sub': 'c=${P.Arn};' },
    subVariable: { 'Fn::Sub': ['c=${V};', { V: Arn }] },
    unusedVariable: { 'Fn::Sub': ['c', { V: Arn }] },
    nestedSub: { 'Fn::Sub': ['c=${V};', { V: { 'Fn::Sub': '${P.Arn}/x' } }] },
    join: joined,
    joinOfJoin: { 'Fn::Join': ['', ['a', joined]] },
    joinOfSelected: { 'Fn::Join': ['', ['a', { 'Fn::Select': [1, ['z', Arn]] }]] },
    joinOfWholeSplit: { 'Fn::Join': ['-', { 'Fn::Split': ['-', Arn] }] },
    cut,
    joinOfCut: { 'Fn::Join': ['', ['a', cut]] },
    joinOfCutBesideReference: { 'Fn::Join': ['', [cut, TOKEN]] },
    regionOfArn: pieceOf(3, ':'),
    joinOfRegion: { 'Fn::Join': ['', ['a', pieceOf(3, ':')]] },
    firstPiece: pieceOf(0),
    lastPiece: pieceOf(1),
    wholeReferencePiece: { 'Fn::Join': ['', ['a', pieceOf(1, 'parameter/')]] },
    bareReferencePiece: pieceOf(1, 'parameter/'),
    pieceAfterReference: pieceOf(6, ':'),
    unselected: { 'Fn::Select': [0, ['z', Arn]] },
    base64: { 'Fn::Base64': Arn },
    base64OfJoin: { 'Fn::Base64': joined },
    map: { a: { b: joined } },
    mapOfBare: { a: { b: Arn } },
    joinBesideBare: { a: joined, b: Arn },
    list: [{ 'Fn::Sub': 'c=${P.Arn};' }],
  };
  for (const [producer, attributes] of [
    ['an ARN over the secret', (id: string) => (id === 'P' ? { Arn: `arn:aws:ssm:us-east-1:123456789012:parameter/${A}:v:w:x:y:z` } : {})],
    ['public text that happens to hold it', (id: string) => (id === 'P' ? { Arn: `a:b:c:d-e-f/parameter/${A}istrators:v:w:x:y:z` } : {})],
    ['two secrets', (id: string) => (id === 'P' ? { Arn: `a:b:c:us/${A}/parameter/${NOECHO}:v:w:x:y:z` } : {})],
  ] as const) {
    const refused: string[] = [];
    for (const [shape, value] of Object.entries(EMBEDDED)) {
      it(`${shape} over ${producer}: refused only where the property still holds the reference`, async () => {
        const outcome = async (sends: boolean): Promise<{ first: unknown; second: unknown; e: Engine }> => {
          H.sendsReferences = sends;
          const e = engine([['P'], ['R']], { attributesOf: attributes });
          const body = (description: string): CloudFormationTemplate =>
            stack({ P: parameter(TOKEN, { Description: SECOND }), R: parameter(value, { Description: description }) });
          await e.deploy(body('a'));
          const first = e.sent.get('R')!['Value'];
          e.sent.clear();
          await e.deploy(body('b')).catch(() => undefined);
          return { first, second: e.sent.get('R')?.['Value'], e };
        };
        const before = await outcome(true);
        const now = await outcome(false);
        if (JSON.stringify(before.second) !== JSON.stringify(before.first)) {
          refused.push(shape);
          expect(now.second).toBeUndefined();
          return;
        }
        expect(now.second).toEqual(now.first);
        expect(leaks({ ...now.e, written: now.e.written.slice(-1) }, ['QZXWVUTSRP'], undefined)).toEqual([]);
      });
    }
    it(`${producer}: both outcomes occur`, () => {
      expect(refused).toEqual(expect.arrayContaining(['bare', 'base64', 'mapOfBare', 'joinBesideBare']));
      expect(refused).not.toEqual(expect.arrayContaining(['sub']));
    });
  }

  it('an unchanged reader is not refused', async () => {
    const e = engine([['P'], ['R']], { attributesOf });
    await e.deploy(template('a'));
    e.ops.length = 0;
    await e.deploy(template('a'));
    expect(e.ops).toEqual([]);
  });
});


describe('text an attribute composes around a whole NoEcho value', () => {
  const Arn = (value: unknown): string => `arn:aws:ssm:us-east-1:123456789012:parameter/${String(value)}`;
  const outputs = {
    O: { Value: attr('P', 'Arn') },
    J: { Value: { 'Fn::Join': ['-', ['a', attr('P', 'Arn')]] } },
  };
  for (const [name, value] of Object.entries({
    whole: { Ref: 'Np' },
    joined: { 'Fn::Join': [':', ['pre', { Ref: 'Np' }]] },
  })) {
    it(`${name}: no output stores it on the deploy that creates the producer, nor on the next`, async () => {
      const e = engine([['P'], ['R']], {
        attributesOf: (id, props) => (id === 'P' ? { Arn: Arn(props['Value']) } : {}),
      });
      const template = stack({ P: parameter(value), R: parameter(attr('P', 'Arn')) }, outputs);
      for (const run of ['first', 'second']) {
        const result = await e.deploy(template);
        expect(leaks(e, ['NNBBVVCCXX', 'ZZLLKKJJHH'], result), run).toEqual([]);
        expect(e.state().outputs['O'], run).toBe('***');
        expect(e.state().outputs['J'], run).toContain('***');
      }
    });
  }

  it('an output keeps it where the value is the public name of the resource', async () => {
    const e = engine([['P']], {
      idOf: () => NOECHO,
      attributesOf: (_id, props) => ({ Arn: Arn(props['Value']) }),
    });
    await e.deploy(stack({ P: parameter({ Ref: 'Np' }) }, outputs));
    expect(e.state().outputs['O']).toBe(Arn(NOECHO));
  });
});

describe('an object attribute that mixes a piece and a whole secret', () => {
  const variables = { A: split(TOKEN), B: TOKEN };
  const SHAPES: Record<string, unknown> = {
    plain: { Variables: variables },
    ifWhole: { 'Fn::If': ['Yes', { Variables: variables }, { Ref: 'AWS::NoValue' }] },
    ifMember: { Variables: { 'Fn::If': ['Yes', variables, {}] } },
    ifLeaf: { Variables: { A: { 'Fn::If': ['Yes', split(TOKEN), 'z'] }, B: TOKEN } },
  };
  for (const [name, Environment] of Object.entries(SHAPES)) {
    it(`${name}: an unchanged redeploy sends nothing, and an edited reader gets the real values`, async () => {
      const e = engine([['P'], ['R']]);
      const template = (description: string): CloudFormationTemplate =>
        stack({
          P: { Type: 'AWS::Lambda::Function', Properties: { Environment } },
          R: parameter(attr('P', 'Environment'), { Description: description }),
        });
      await e.deploy(template('a'));
      e.ops.length = 0;
      await e.deploy(template('a'));
      expect(e.ops).toEqual([]);
      const result = await e.deploy(template('b'));
      expect(e.ops).toEqual(['update R']);
      expect(e.sent.get('R')!['Value']).toEqual({ Variables: { A: 'QZXWVUTSRP', B: A } });
      expect(leaks(e, ['QZXWVUTSRP', 'LKJHGFDSAM'], result)).toEqual([]);
    });
  }
});

describe('an output over an attribute whose reference stays as recorded', () => {
  it('keeps the reference inside the text', async () => {
    const e = engine([['P', 'X']], {
      attributesOf: (id, props) => (id === 'P' ? { Arn: `arn:aws:x:::p/${String(props['Value'])}` } : {}),
    });
    const template = (x: string): CloudFormationTemplate =>
      stack({ P: parameter(TOKEN), X: parameter(x) }, { O: { Value: attr('P', 'Arn') } });
    await e.deploy(template('1'));
    expect(e.state().outputs['O']).toBe(`arn:aws:x:::p/${TOKEN}`);
    await e.deploy(template('2'));
    expect(e.state().outputs['O']).toBe(`arn:aws:x:::p/${TOKEN}`);
  });
});

describe('the guards of an evaluated or fresh read', () => {
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  const record = (extra: Partial<ResourceState>): ResourceState =>
    ({
      physicalId: 'p',
      resourceType: 'AWS::SSM::Parameter',
      properties: { Type: 'String', Value: '***' },
      attributes: { Value: '***' },
      dependencies: [],
      ...extra,
    }) as ResourceState;

  it('an attribute recorded as NoEcho is never answered from the parameter of today', async () => {
    const read = (resource: ResourceState): Promise<{ value: unknown } | undefined> => {
      const template = stack({ P: parameter({ Ref: 'Np' }) });
      const bag: RecordedSecretValues = new Map([[NOECHO, '***']]);
      const context = {
        template,
        resources: { P: resource },
        parameters: { Np: NOECHO },
        conditions: { Yes: true, No: false },
        recordedSecretValues: bag,
        inheritedSecrets: new Map([[NOECHO, '***']]),
      } as unknown as ResolverContext;
      return evaluateRecordedSecretEcho(resolver, 'P', 'Value', '***', resource, context, undefined);
    };
    expect(await read(record({ noEchoAttributeNames: ['Value'] }))).toBeUndefined();
    expect(await read(record({}))).toEqual({ value: NOECHO });
  });

  it('a secret inside the physical id of its producer is left to the physical-name rules', () => {
    const read = (physicalId: string): { settled: boolean; carried: number } => {
      const producer: RecordedSecretValues = new Map();
      recordSecretResolution(producer, TOKEN, A, { pairEvidence: true });
      const bag: RecordedSecretValues = new Map();
      const Arn = `arn:aws:ssm:us-east-1:123456789012:parameter/${A}`;
      const context = {
        resources: { P: record({ physicalId, properties: { Value: A }, attributes: { Arn } }) },
        parameters: {},
        recordedSecretValues: bag,
        producerSecrets: () => producer,
        producerTemplateProperties: () => ({ Value: TOKEN }),
      } as unknown as ResolverContext;
      const settled = noteFreshSecretEcho(resolver, 'P', 'Arn', Arn, context, undefined);
      return { settled, carried: bag.size };
    };
    expect(read(`/app/${A}`)).toEqual({ settled: false, carried: 0 });
    expect(read('p')).toEqual({ settled: false, carried: 1 });
  });
});

describe('a parent resource that reads a piece back as a nested output', () => {
  const directories: string[] = [];
  afterAll(() => {
    for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  });
  const In = { Ref: 'In' };
  const Out = { 'Fn::GetAtt': ['Child', 'Outputs.Out'] };
  const CHILDREN: Record<string, [passed: unknown, output: unknown, value: string]> = {
    'the parent cuts': [split(TOKEN), In, 'QZXWVUTSRP'],
    'the child cuts': [TOKEN, split(In), 'QZXWVUTSRP'],
    'the child composes': [split(TOKEN), { 'Fn::Join': ['/', ['u', In]] }, 'u/QZXWVUTSRP'],
  };
  const READS: Record<string, [unknown, string]> = {
    bare: [Out, ''],
    sub: [{ 'Fn::Sub': 'x/${Child.Outputs.Out}' }, 'x/'],
  };
  for (const [name, [passed, output, value]] of Object.entries(CHILDREN)) {
    for (const [shape, [read, prefix]] of Object.entries(READS)) {
      for (const depth of [1, 2]) {
        const start = (options: Record<string, unknown> = {}) => rig({ passed, output, read, depth, options });
        const title = `${name} / ${shape} / ${depth === 1 ? 'child' : 'grandchild'}`;

        it(`${title}: masked, and an unchanged redeploy sends nothing, after a rotation too`, async () => {
          const { parent, deploy, runs, clean } = start();
          await deploy('a');
          expect(parent.sent.get('R')!['Value']).toBe(prefix + value);
          expect(parent.state().resources['R']!.properties['Value']).toBe('***');
          runs.length = 0;
          for (const rotated of [false, false, true]) {
            if (rotated) H.secrets.set('s-a', 'NEWHEADXXX-NEWTAILYYY');
            await deploy('a');
            expect(parent.ops).toEqual([]);
          }
          expect(runs).toEqual([]);
          clean();
        });

        it(`${title}: an edited and a new reader get the value from a run that changes no resource`, async () => {
          const { parent, deploy, template, runs, clean } = start();
          await deploy('a');
          const { changes } = await diffOf(parent, template('b'), {});
          expect([...changes.values()].filter((c) => c.changeType !== 'NO_CHANGE').map((c) => c.logicalId)).toEqual(['R']);
          runs.length = 0;
          await deploy('b');
          expect(parent.ops).toEqual(['update Child', 'update R']);
          expect(parent.sent.get('R')).toMatchObject({ Value: prefix + value, Description: 'b' });
          expect(runs).toEqual(Array.from({ length: depth }, () => []));
          await deploy('b');
          expect(parent.ops).toEqual([]);
          await deploy('b', { N: parameter(read) });
          expect(parent.ops).toEqual(['update Child', 'create N']);
          expect(parent.sent.get('N')!['Value']).toBe(prefix + value);
          clean();
        });

        it(`${title}: a later failure rolls the edited reader back, and the retry works`, async () => {
          const { parent, deploy, clean } = start();
          await deploy('a', { Z: parameter('1') });
          const before = structuredClone(parent.sent.get('R')!);
          await deploy('b', { Z: parameter('2') }, ['Z']).catch(() => undefined);
          expect(parent.ops.filter((op) => op.endsWith(' R'))).toEqual(['update R', 'update R']);
          expect(parent.sent.get('R')).toEqual(before);
          expect(parent.state().resources['R']!.properties).toMatchObject({ Value: '***', Description: 'a' });
          await deploy('a', { Z: parameter('1') });
          expect(parent.ops).toEqual([]);
          await deploy('b', { Z: parameter('2') });
          expect(parent.sent.get('R')).toMatchObject({ Value: prefix + value, Description: 'b' });
          clean();
        });

        it(`${title}: a failed reader kept by --no-rollback is sent by the retry`, async () => {
          const { parent, deploy, clean } = start({ noRollback: true });
          await deploy('a');
          await deploy('b', {}, ['R']).catch(() => undefined);
          expect(parent.ops).toEqual(['update Child']);
          await deploy('b');
          expect(parent.sent.get('R')).toMatchObject({ Value: prefix + value, Description: 'b' });
          await deploy('b');
          expect(parent.ops).toEqual([]);
          clean();
        });
      }
    }
  }

  const UNSUPPLIED: Record<string, { output: unknown; inside: Record<string, unknown>; childExtra: EngineOptions }> = {
    "an access key's secret": {
      output: { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] },
      inside: { Key: { Type: 'AWS::IAM::AccessKey', Properties: { UserName: 'u' } } },
      childExtra: {
        attributesOf: (id) => (id === 'Key' ? { SecretAccessKey: 'QZXWVUTSRP' } : {}),
        noEchoOf: (id) => (id === 'Key' ? ['SecretAccessKey'] : []),
      },
    },
    "a custom resource's NoEcho data": {
      output: { 'Fn::GetAtt': ['Made', 'Token'] },
      inside: { Made: { Type: 'Custom::Token', Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f' } } },
      childExtra: {
        attributesOf: (id) => (id === 'Made' ? { Token: 'QZXWVUTSRP' } : {}),
        noEchoOf: (id) => (id === 'Made' ? ['Token'] : []),
      },
    },
  };
  for (const [name, given] of Object.entries(UNSUPPLIED)) {
    for (const depth of [1, 2]) {
      it(`${name}, depth ${depth}: a reader no run can serve is refused before any operation`, async () => {
        const { parent, deploy, runs, clean } = rig({ passed: 'plain', read: Out, depth, options: {}, ...given });
        await deploy('a');
        expect(parent.sent.get('R')!['Value']).toBe('QZXWVUTSRP');
        runs.length = 0;
        await expect(deploy('a', { N: parameter(Out), Z: parameter('1') })).rejects.toThrow(/Child\.Outputs\.Out/);
        expect(parent.ops).toEqual([]);
        await expect(deploy('b')).rejects.toThrow();
        expect(parent.ops).toEqual([]);
        expect(runs).toEqual([]);
        await deploy('a');
        expect(parent.ops).toEqual([]);
        clean();
      });
    }
  }

  const MOVES: Record<string, unknown> = {
    'other text': { 'Fn::Sub': 'y/${Child.Outputs.Out}' },
    'the bare value': Out,
    'a literal': 'plain-text',
  };
  const PASSED: Record<string, unknown> = { reference: split(TOKEN), NoEcho: split({ Ref: 'Np' }) };
  for (const [source, passed] of Object.entries(PASSED)) {
    const piece = source === 'NoEcho' ? 'NNBBVVCCXX' : 'QZXWVUTSRP';
    for (const [move, read] of Object.entries(MOVES)) {
      for (const separate of [false, true]) {
        it(`a piece of a ${source} moved to ${move}: a ${separate ? 'separate' : 'automatic'} rollback never claims the new value as the old one`, async () => {
          const { parent, deploy, rigged } = rig({ passed, output: In, read: { 'Fn::Sub': 'x/${Child.Outputs.Out}' }, depth: 1, options: { noRollback: separate } });
          await deploy('a', { Z: parameter('1') });
          await deploy('a', { Z: parameter('1') });
          // Without a MAC, a nested stack that reads a NoEcho parameter is sent on every deploy.
          const unchanged = [...parent.ops];
          if (source === 'reference') expect(unchanged).toEqual([]);
          const first = rigged.read;
          rigged.read = read;
          parent.written.length = 0;
          H.lines.length = 0;
          await deploy('a', { Z: parameter('2') }, ['Z']).catch(() => undefined);
          const moved = structuredClone(parent.sent.get('R')!);
          expect(moved['Value']).not.toBe(`x/${piece}`);
          if (separate) {
            const { result, resources } = await separateRollback(parent);
            expect(result.failures).toBe(0);
            parent.mutate((state) => {
              state.resources = resources;
            });
          }
          const text = H.lines.join('\n');
          if (parent.sent.get('R')!['Value'] !== `x/${piece}`) {
            expect(text).not.toMatch(/ R restored successfully(?!; Value keeps)/);
          }
          rigged.read = first;
          await deploy('a', { Z: parameter('1') });
          expect(parent.sent.get('R')!['Value']).toBe(`x/${piece}`);
          await deploy('a', { Z: parameter('1') });
          expect(parent.ops).toEqual(unchanged);
          expect(leaks(parent, [piece], undefined)).toEqual([]);
        });
      }
    }
  }

  it('a moved property is restored where the old record still holds it in the clear', async () => {
    const { parent, deploy, rigged } = rig({ passed: split(TOKEN), output: In, read: { 'Fn::Sub': 'x/${Child.Outputs.Out}' }, depth: 1, options: {} });
    await deploy('a', { Z: parameter('1') });
    parent.mutate((state) => {
      const record = state.resources['R'] as unknown as Record<string, unknown>;
      for (const bag of ['properties', 'attributes', 'observedProperties']) {
        if (record[bag] !== undefined) (record[bag] as Record<string, unknown>)['Value'] = 'x/QZXWVUTSRP';
      }
      for (const key of Object.keys(record)) if (/^masked|^noEcho/.test(key)) delete record[key];
    });
    parent.written.length = 0;
    rigged.read = { 'Fn::Sub': 'y/${Child.Outputs.Out}' };
    await deploy('a', { Z: parameter('2') }, ['Z']).catch(() => undefined);
    expect(parent.sent.get('R')!['Value']).toBe('x/QZXWVUTSRP');
    expect(H.lines.join('\n')).toMatch(/R restored successfully$/m);
    expect(H.lines.join('\n')).not.toContain('QZXWVUTSRP');
  });

  for (const [name, [passed, output]] of Object.entries(CHILDREN)) {
    for (const depth of [1, 2]) {
      it(`${name}, depth ${depth}: an edit of the nested stack's Tags alone does not send an unchanged reader`, async () => {
        const { parent, deploy, rigged } = rig({ passed, output, read: Out, depth, options: {}, parentExtra: { unreadable: ['Value'] } });
        await deploy('a');
        rigged.tags = [{ Key: 'k', Value: 'v' }];
        await deploy('a');
        expect(parent.ops).toEqual(['update Child']);
        await deploy('a');
        expect(parent.ops).toEqual([]);
      });
    }
  }

  it("an edit of the nested stack's Tags with a new NoEcho value still sends the reader", async () => {
    const { parent, deploy, rigged } = rig({ passed: split({ Ref: 'Np' }), output: In, read: Out, depth: 1, options: {}, parentExtra: { unreadable: ['Value'] } });
    await deploy('a');
    rigged.tags = [{ Key: 'k', Value: 'v' }];
    parent.configure({ parameters: { Np: 'OTHERNOECHO-TAIL' } });
    await deploy('a');
    expect(parent.sent.get('R')!['Value']).toBe('OTHERNOECHO');
  });

  it('a nested stack whose output text changed still reaches its reader', async () => {
    const { parent, deploy, rigged } = rig({ passed: split(TOKEN), output: In, read: Out, depth: 1, options: {}, parentExtra: { unreadable: ['Value'] } });
    await deploy('a');
    rigged.output = { 'Fn::Join': ['/', ['u', In]] };
    rigged.url = 'https://example.com/t2.json';
    await deploy('a');
    expect(parent.sent.get('R')!['Value']).toBe('u/QZXWVUTSRP');
  });

  it('after a rotation the rollback of an edited reader says which value it sent', async () => {
    const { parent, deploy } = rig({ passed: split(TOKEN), output: In, read: Out, depth: 1, options: {} });
    await deploy('a', { Z: parameter('1') });
    H.secrets.set('s-a', 'NEWHEADXXX-NEWTAILYYY');
    await deploy('b', { Z: parameter('2') }, ['Z']).catch(() => undefined);
    expect(parent.sent.get('R')).toMatchObject({ Value: 'NEWHEADXXX', Description: 'a' });
    expect(H.lines.join('\n')).toMatch(/R restored successfully; Value keeps the value AWS holds now/);
  });

  it('a recreated reader gets the value from a run of the nested stack', async () => {
    const { parent, deploy } = rig({ passed: split(TOKEN), output: In, read: Out, depth: 1, options: {} });
    await deploy('a');
    parent.configure({ recreateTargets: { stackName: 'stack', viaCcApi: new Set(['R']), viaSdkProvider: new Set() }, forceStatefulRecreation: true });
    await deploy('a');
    expect(parent.ops[0]).toBe('update Child');
    expect(parent.ops).toContain('create R');
    expect(parent.sent.get('R')!['Value']).toBe('QZXWVUTSRP');
  });

  it('the plan line names the run apart from the updates', async () => {
    const { deploy } = rig({ passed: split(TOKEN), output: In, read: Out, depth: 1, options: {} });
    await deploy('a');
    H.lines.length = 0;
    const result = (await deploy('b')) as DeployResult;
    expect(H.lines.join('\n')).toMatch(/1.* to update, .*1.* nested stack\(s\) to run again for their outputs/);
    expect(result).toMatchObject({ updated: 1 });
  });

  interface Rig {
    /** What the next deploy uses. */
    rigged: { output: unknown; passed: unknown; read: unknown; url: string; tags: unknown };
    children: Map<string, Engine>;
    parent: Engine;
    /** The operations of each nested run since the last reset. */
    runs: string[][];
    template: (description: string, more?: Record<string, unknown>) => CloudFormationTemplate;
    deploy: (description: string, more?: Record<string, unknown>, fail?: string[]) => Promise<unknown>;
    clean: () => void;
  }
  function rig(given: { passed: unknown; output: unknown; read: unknown; depth: number; options: Record<string, unknown>; inside?: Record<string, unknown>; parentExtra?: EngineOptions; childExtra?: EngineOptions }): Rig {
    const { passed, output, read, depth, options, inside = {}, childExtra = {} } = given;
    const directory = mkdtempSync(join(tmpdir(), 'nested-output-'));
    directories.push(directory);
    const children = new Map<string, Engine>();
    const written = new Map<number, CloudFormationTemplate>();
    const childTemplate = (level: number): CloudFormationTemplate => ({
      Parameters: { In: { Type: 'String' } },
      Resources: {
        K: parameter('k'),
        ...(level === depth
          ? structuredClone(inside)
          : { Child: { Type: 'AWS::CloudFormation::Stack', Metadata: { 'aws:asset:path': `${level + 1}.json` }, Properties: { TemplateURL: 'https://example.com/g.json', Parameters: { In } } } }),
      },
      Outputs: { Out: { Value: level === depth ? structuredClone(rigged.output) : Out } },
    }) as never;
    const rigged = { output, passed, read, url: 'https://example.com/t.json', tags: undefined as unknown };
    const scope = (below: string, level: number): NestedStackProviderContext =>
      ({ parentStackName: below, parentRegion: 'us-east-1', nestedTemplates: { Child: join(directory, `${level}.json`) } }) as never;
    const writeTemplates = (): void => {
      for (let level = 1; level <= depth; level += 1) {
        written.set(level, childTemplate(level));
        writeFileSync(join(directory, `${level}.json`), JSON.stringify(written.get(level)));
      }
    };
    const runs: string[][] = [];
    const engines: Engine[] = [];
    /** `depth` nested stacks below `parentStack`; the innermost one computes the output. */
    const nestedRow = (level: number, below: string): EngineOptions => {
      const inner = level === depth;
      const stackName = `${below}~Child`;
      const child = engine(inner ? [['K'], Object.keys(inside)] : [['Child'], ['K']], inner ? childExtra : nestedRow(level + 1, stackName));
      children.set(stackName, child);
      engines.push(child);
      let attributes: Record<string, unknown> = {};
      const run = async (type: string, props: Record<string, unknown>, context?: Record<string, unknown>): Promise<void> => {
        if (type !== 'AWS::CloudFormation::Stack') return;
        if (context?.['replayingState'] === true) {
          expect(context['nestedOutputsRead']).toBe(true);
          return;
        }
        const bag = getCurrentResourceSecrets();
        const classes = passedParameterClassesOf(bag);
        child.configure({
          stackName,
          parameters: props['Parameters'],
          ...(bag && carriesInheritedRedaction(bag) && { inheritedSecrets: bag }),
          inheritedReferenceProvenance: snapshotPassProvenance(bag),
          ...(classes && { passedParameterClasses: classes }),
          passedNoEchoParameters: passedNoEchoParametersOf(bag),
          parentStackInfo: { parentStack: below, parentLogicalId: 'Child', parentRegion: 'us-east-1' },
        });
        child.ops.length = 0;
        const result = await withNestedStackContext(inner ? ({ ...scope(stackName, level + 1), nestedTemplates: {} } as never) : scope(stackName, level + 1), () => child.deploy(written.get(level)!));
        noteChildRun(getCurrentNestedStackContext()!, result as DeployResult);
        runs.push(child.ops.filter((op) => !op.endsWith(' Child')));
        expect((child.state().outputs as Record<string, unknown>)['Out']).toBe('***');
        const identity = credentialFingerprint(ambientCredentialConfig());
        attributes = { 'Outputs.Out': recoverMaskedOutput(identity, stackName, 'us-east-1', 'Out') };
      };
      return {
        recordOf: (name) => children.get(name)?.state(),
        onCreate: run,
        onUpdate: run,
        attributesOf: (id) => (id === 'Child' ? attributes : {}),
        noEchoOf: (id) => (id === 'Child' ? ['Outputs.Out'] : []),
      };
    };
    const parent = engine([['Child'], ['R', 'N'], ['Z']], { ...nestedRow(1, 'stack'), options, ...given.parentExtra });
    engines.push(parent);
    const template = (description: string, more: Record<string, unknown> = {}): CloudFormationTemplate =>
      stack({
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: rigged.url, Parameters: { In: rigged.passed }, ...(rigged.tags !== undefined && { Tags: rigged.tags }) },
        },
        R: parameter(rigged.read, { Description: description }),
        ...more,
      });
    return {
      rigged,
      children,
      parent,
      runs,
      template,
      deploy: async (description, more = {}, fail = []) => {
        // Each `cdkd deploy` is its own process.
        clearRecoverableMaskedOutputs();
        parent.ops.length = 0;
        writeTemplates();
        return withNestedStackContext(scope('stack', 1), () => parent.deploy(template(description, more), fail));
      },
      clean: () => {
        for (const e of engines) expect(leaks(e, ['QZXWVUTSRP'], undefined)).toEqual([]);
      },
    };
  }
});

/** `cdkd rollback` in a later process: only the journal and the records are left. */
async function separateRollback(
  e: Engine
): Promise<{ result: { failures: number }; resources: Record<string, ResourceState> }> {
  const journal = e.written.filter((text) => text.startsWith('journal ')).map((text) => JSON.parse(text.slice(8)) as unknown[]);
  const { operations } = journal.at(-1)!.find((arg) => (arg as { operations?: unknown })?.operations) as { operations: never[] };
  const { resources } = structuredClone(e.state());
  const registry = { getProvider: () => e.provider, getProviderFor: () => ({ provider: e.provider, provisionedBy: 'sdk' }) };
  const result = await replayRollback(operations, resources, 'stack', { providerRegistry: registry, region: 'us-east-1', logger: getLogger() } as never, {} as never);
  return { result, resources };
}

describe('an old record repaired by a deploy that also changes the reader', () => {
  for (const older of [false, true]) {
    it(`a parent's rollback restores a nested stack's reader of a piece, record of an older cdkd ${older}`, async () => {
      const e = engine([['P'], ['R']], {
        options: {
          eventRecorder: { runId: `child-run-${older}`, record: () => undefined },
          parentStackInfo: { parentStack: 'stack', parentLogicalId: 'Child', parentRegion: 'us-east-1' },
        },
      });
      e.configure({ stackName: 'stack~Child' });
      const template = (description: string): CloudFormationTemplate =>
        stack({ P: parameter(split(TOKEN)), R: parameter(attr('P'), { Description: description }) });
      await e.deploy(template('a'));
      const before = structuredClone(e.sent.get('R')!);
      if (older) writeInTheClear(e, { R: before });
      e.written.length = 0;
      await e.deploy(template('b'));
      const segments = e.written
        .filter((text) => text.startsWith('journal '))
        .map((text) => (JSON.parse(text.slice(8)) as unknown[])[2]);
      expect(segments).toHaveLength(1);
      e.ops.length = 0;
      const region = 'us-east-1';
      const args = {
        ctx: {
          stateBackend: {
            ...e.backend,
            loadRollbackJournal: async () => ({ segments }),
            readOwnStateWrite: async () => ({ kind: 'own', etag: 'e' }),
            stackRef: (name: string) => name,
            loadCreateTokenLedger: async () => null,
            saveCreateTokenLedger: async () => undefined,
          },
          lockManager: { acquireLockWithRetry: async () => true, releaseLock: async () => undefined, listRetiringExports: async () => undefined },
          providerRegistry: { getProvider: () => e.provider, getProviderFor: () => ({ provider: e.provider, provisionedBy: 'sdk' }) },
          parentStackName: 'stack',
          parentRegion: region,
          exportIndexStore: { updateForStack: async () => undefined },
        },
        logicalId: 'Child',
        childStackName: 'stack~Child',
        region,
        run: { runId: `child-run-${older}`, settled: new Map(), restored: new Set(), undone: new Set(), owing: new Set(), journaled: true, warnings: 0 },
        logger: getLogger(),
      };
      await revertNestedChildFromJournal(args as never);
      expect(e.ops).toEqual(['update R']);
      expect(e.sent.get('R')).toEqual(before);
      expect(leaks(e, ['QZXWVUTSRP'], undefined)).toEqual([]);
    });
  }

  for (const [name, value] of Object.entries({ whole: TOKEN, piece: split(TOKEN) })) {
    for (const older of [false, true]) {
      it(`a separate rollback after --no-rollback: ${name}, record of an older cdkd ${older}`, async () => {
        const e = engine([['P'], ['R'], ['Z']], { options: { noRollback: true } });
        const template = (description: string, last: string): CloudFormationTemplate =>
          stack({ P: parameter(value), R: parameter(attr('P'), { Description: description }), Z: parameter(last) });
        await e.deploy(template('a', '1'));
        const before = structuredClone(e.sent.get('R')!);
        if (older) writeInTheClear(e, { R: before, Z: e.sent.get('Z')! });
        e.written.length = 0;
        await e.deploy(template('b', '2'), ['Z']).catch(() => undefined);
        expect(e.sent.get('R')!['Description']).toBe('b');
        const journal = e.written.filter((text) => text.startsWith('journal ')).map((text) => JSON.parse(text.slice(8)) as unknown[]);
        const { operations } = journal.at(-1)!.find((arg) => (arg as { operations?: unknown })?.operations) as { operations: never[] };
        const { resources } = structuredClone(e.state());
        e.ops.length = 0;
        const registry = {
          getProvider: () => e.provider,
          getProviderFor: () => ({ provider: e.provider, provisionedBy: 'sdk' }),
        };
        const result = await replayRollback(operations, resources, 'stack', { providerRegistry: registry, region: 'us-east-1', logger: getLogger() } as never, {} as never);
        if (name === 'whole') {
          expect(result.failures).toBe(0);
          expect(e.sent.get('R')).toEqual(before);
        } else {
          // Only plain text in the journal could tell this process the piece: the one AWS holds is kept.
          expect(result.failures).toBe(older ? 1 : 0);
          expect(e.sent.get('R')!['Value']).toBe(before['Value']);
        }
        await e.deploy(template('a', '1'));
        expect(e.sent.get('R')).toEqual(before);
        expect(leaks(e, ['QZXWVUTSRP'], undefined)).toEqual([]);
      });
    }
  }

  for (const [name, value] of Object.entries({ whole: TOKEN, piece: split(TOKEN) })) {
    const template = (description: unknown): CloudFormationTemplate =>
      ({
        ...stack({ P: parameter(value), R: parameter(attr('P'), { Description: description }) }),
        Parameters: { Np: { Type: 'String', NoEcho: true } },
      }) as never;

    it.each([[false, false], [false, true], [true, false], [true, true]])(`${name}: a refused update of a changed NoEcho value is sent again by the retry, MACs %s, --no-rollback %s`, async (macs, noRollback) => {
      H.macs = macs;
      const options = { noRollback, parameters: { Np: NOECHO } };
      const e = engine([['P'], ['R']], { options });
      await e.deploy(template({ Ref: 'Np' }));
      const macOf = (): string | undefined => /"kms-hmac-sha256:[^"]*"/.exec(JSON.stringify(e.state().resources['R']))?.[0];
      const sentMac = macOf();
      expect(sentMac !== undefined).toBe(macs);
      const plain = e.sent.get('R')!['Value'];
      e.mutate((state) => {
        const record = state.resources['R']! as unknown as Record<string, Record<string, unknown>>;
        for (const field of ['properties', 'attributes', 'observedProperties']) {
          if (record[field]) record[field]!['Value'] = plain;
        }
        for (const field of ['maskedPropertyFingerprints', 'maskedPropertyInputFingerprints']) {
          if (record[field]) delete record[field]!['Value'];
        }
      });
      options.parameters = { Np: 'RRTTYYUUII-OOPPAASSDD' };
      e.ops.length = 0;
      e.written.length = 0;
      await e.deploy(template({ Ref: 'Np' }), ['R']).catch(() => undefined);
      expect(e.ops).toEqual([]);
      // The MAC of the refused value must not stand for the one AWS holds.
      expect([sentMac, undefined]).toContain(macOf());
      await e.deploy(template({ Ref: 'Np' }));
      expect(e.sent.get('R')).toMatchObject({ Value: plain, Description: 'RRTTYYUUII-OOPPAASSDD' });
      expect(leaks(e, ['QZXWVUTSRP', 'RRTTYYUUII'], undefined)).toEqual([]);
    });
  }
});

describe('a child stack that cuts a piece itself', () => {
  interface Run {
    child: Engine;
    parent: Engine;
    template: () => CloudFormationTemplate;
    /** `parentMoves: false` leaves the parent's row as it was. */
    deploy: (body: Record<string, unknown>, parentMoves?: boolean) => Promise<void>;
  }
  const nested = (passed: unknown, more: Record<string, unknown> = {}, levels = [['R']]): Run => {
    const child = engine(levels);
    let body: Record<string, unknown> = {};
    const run = async (_type: string, props: Record<string, unknown>): Promise<void> => {
      const bag = getCurrentResourceSecrets();
      const classes = passedParameterClassesOf(bag);
      child.configure({
        parameters: props['Parameters'],
        ...(bag && carriesInheritedRedaction(bag) && { inheritedSecrets: bag }),
        inheritedReferenceProvenance: snapshotPassProvenance(bag),
        ...(classes && { passedParameterClasses: classes }),
        passedNoEchoParameters: passedNoEchoParametersOf(bag),
        parentStackInfo: { parentStack: 'stack', parentLogicalId: 'Child', parentRegion: 'us-east-1' },
      });
      child.ops.length = 0;
      await child.deploy({ Parameters: PARAMETERS, ...body } as never);
    };
    const parent = engine([['Child']], { onCreate: run, onUpdate: run });
    let count = 0;
    const template = (): CloudFormationTemplate =>
      stack({
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: {
            TemplateURL: 'https://example.com/t.json',
            Parameters: { In: passed, ...more },
            Tags: [{ Key: 'n', Value: String(count) }],
          },
        },
      });
    return {
      child,
      parent,
      template,
      deploy: async (next, parentMoves = true) => {
        body = next;
        if (parentMoves) count += 1;
        await parent.deploy(template());
      },
    };
  };
  const PARAMETERS = {
    In: { Type: 'String' },
    Pub: { Type: 'String', Default: `${A}-prod` },
    Other: { Type: 'String', Default: 'none' },
  };
  const In = { Ref: 'In' };
  const CUTS: [string, unknown, unknown, string, string][] = [];
  for (const [secret, token, index, piece] of [
    ['a Secrets Manager secret', TOKEN, 0, 'QZXWVUTSRP'],
    ['a SecureString', SECURE_TOKEN, 0, 'QZXWVUTSRP'],
    ['a short piece', SHORT_TOKEN, 1, 'Zk'],
  ] as const) {
    CUTS.push(
      [`${secret}, split`, token, split(In, index), piece, piece],
      [`${secret}, split of a Sub`, token, split({ 'Fn::Sub': '${In}' }, index), piece, piece],
      [`${secret}, joined piece`, token, { 'Fn::Join': ['/', ['x', split(In, index)]] }, `x/${piece}`, piece]
    );
  }
  it.each(CUTS)('%s: masked, sent once, and repaired in an older record', async (_name, token, value, real, piece) => {
    const { child, deploy } = nested(token);
    const body = (description: string): Record<string, unknown> => ({
      Resources: { R: parameter(value, { Description: description }) },
      Outputs: { O: { Value: value }, Whole: { Value: In } },
    });
    const check = (): void => {
      expect(child.sent.get('R')!['Value']).toBe(real);
      expect(child.state().resources['R']!.properties['Value']).toBe('***');
      expect(child.state().outputs).toEqual({ O: '***', Whole: token });
      expect(leaks(child, [piece], undefined)).toEqual([]);
    };
    await deploy(body('a'));
    check();
    await deploy(body('a'));
    expect(child.ops).toEqual([]);
    check();
    await deploy(body('b'));
    expect(child.ops).toEqual(['update R']);
    check();

    writeInTheClear(child, { R: child.sent.get('R')! });
    H.lines.length = 0;
    await deploy(body('b'));
    expect(child.ops).toEqual([]);
    // Saves made before the repair copy the outputs the older cdkd stored.
    child.written.splice(0, child.written.length - 1);
    check();
  });

  /** `cdkd scrub` over the parent, then over its child with what the parent hands down. */
  const scrubNested = async (run: Run, body: Record<string, unknown>): Promise<void> => {
    const scrub = async (e: Engine, stackInfo: unknown, extra: object): Promise<Awaited<ReturnType<typeof scrubStack>>> =>
      scrubStack(
        stackInfo as never,
        'us-east-1',
        {
          getState: async () => ({ state: structuredClone(e.state()), etag: 'e' }),
          saveState: async (_s: string, _r: string, state: StackState) => {
            e.mutate((held) => {
              held.resources = state.resources;
              held.outputs = state.outputs;
            });
            return 'e2';
          },
          purgeNoncurrentVersions: async () => undefined,
          listStacks: async () => [],
        } as never,
        { acquireLockWithRetry: async () => undefined, releaseLock: async () => undefined, listRetiringExports: async () => undefined } as never,
        { dryRun: false, logger: getLogger(), ...extra } as never
      );
    const { nestedChildren } = await scrub(run.parent, { stackName: 'stack', template: run.template() }, {});
    expect(nestedChildren[0]!.input).toBeDefined();
    await scrub(
      run.child,
      { stackName: 'stack', template: { Parameters: PARAMETERS, ...structuredClone(body) } },
      { nestedChild: nestedChildren[0] }
    );
  };

  it.each(CUTS)('%s: an older record under an unchanged parent is repaired by cdkd scrub', async (_name, token, value, _real, piece) => {
    const run = nested(token);
    const body = { Resources: { R: parameter(value) }, Outputs: { O: { Value: value } } };
    await run.deploy(body);
    const fixed = structuredClone(run.child.state().resources['R']!.properties);
    writeInTheClear(run.child, { R: run.child.sent.get('R')! });
    run.child.written.length = 0;
    await run.deploy(body, false);
    expect(run.child.written).toEqual([]);
    expect(JSON.stringify(run.child.state().resources['R']!.properties)).toContain(piece);
    await scrubNested(run, body);
    expect(run.child.state().resources['R']!.properties).toEqual(fixed);
    expect(run.child.state().outputs['O']).toBe('***');
    await run.deploy(body);
    expect(run.child.ops).toEqual([]);
  });

  const PUBLIC_SOURCES: Record<string, { value: unknown; more?: Record<string, unknown> }> = {
    'a default': { value: split({ Ref: 'Pub' }, 2) },
    'a default through Fn::Sub': { value: split({ 'Fn::Sub': '${Pub}' }, 2) },
    'template text': { value: split(`${A}-prod`, 2) },
    'a value the parent passes': { value: split({ Ref: 'Pub' }, 2), more: { Pub: `${A}-prod` } },
  };
  for (const [name, { value, more }] of Object.entries(PUBLIC_SOURCES)) {
    it(`a piece of ${name} that happens to hold the secret stays readable`, async () => {
      const run = nested(TOKEN, more);
      // A public value equal to a whole secret is masked by the value rules, so read a piece past it.
      const body = {
        Resources: { R: parameter(value), W: parameter(In) },
        Outputs: { O: { Value: value } },
      };
      await run.deploy(body);
      expect(run.child.sent.get('R')!['Value']).toBe('prod');
      expect(run.child.state().resources['R']!.properties['Value']).toBe('prod');
      expect(run.child.state().outputs['O']).toBe('prod');
      await scrubNested(run, body);
      expect(run.child.state().resources['R']!.properties['Value']).toBe('prod');
    });
  }

  it('a public attribute without the secret stays readable where it equals a piece', async () => {
    const run = nested(TOKEN, {}, [['P'], ['R']]);
    await run.deploy({
      Resources: { P: parameter('x-LKJHGFDSAM'), R: parameter(split(attr('P'), 1)) },
    });
    expect(run.child.state().resources['R']!.properties['Value']).toBe('LKJHGFDSAM');
  });

  it('pieces of a NoEcho value the parent passes are masked, and an unchanged redeploy sends nothing', async () => {
    const run = nested({ Ref: 'Np' });
    const body = {
      Resources: { R: parameter(split(In)) },
      Outputs: { O: { Value: split(In) } },
    };
    await run.deploy(body);
    expect(run.child.sent.get('R')!['Value']).toBe('NNBBVVCCXX');
    expect(run.child.state().resources['R']!.properties['Value']).toBe('***');
    expect(run.child.state().outputs['O']).toBe('***');
    await run.deploy(body);
    expect(run.child.ops).toEqual([]);
    expect(leaks(run.child, ['NNBBVVCCXX'], undefined)).toEqual([]);
  });

  it('a split that leaves the secret whole keeps the reference', async () => {
    const { child, deploy } = nested({ 'Fn::Join': [':', ['pre', TOKEN]] });
    const body = { Resources: { R: parameter({ 'Fn::Select': [1, { 'Fn::Split': [':', In] }] }) } };
    await deploy(body);
    expect(child.state().resources['R']!.properties['Value']).toBe(TOKEN);
    await deploy(body);
    expect(child.ops).toEqual([]);
  });

  it('a child that moves to another piece sends it', async () => {
    const { child, deploy } = nested(TOKEN);
    await deploy({ Resources: { R: parameter(split(In, 0)) } });
    await deploy({ Resources: { R: parameter(split(In, 1)) } });
    expect(child.ops).toEqual(['update R']);
    expect(child.sent.get('R')!['Value']).toBe('LKJHGFDSAM');
    expect(leaks(child, ['LKJHGFDSAM'], undefined)).toEqual([]);
  });
});

describe('a piece of a secret an attribute returns', () => {
  const HELD = 'CCRRTTPPLL-WWQQSSDDFF';
  const MOVED = 'GGHHJJKKLL-BBNNMMVVCC';
  const custom = (extra: Record<string, unknown> = {}): unknown => ({
    Type: 'Custom::Token',
    Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:handler', ...extra },
  });
  interface Shape {
    make: (read: unknown) => unknown;
    real: (secret: string) => string;
  }
  const at = (i: number) => (s: string) => s.split('-')[i]!;
  const CUTS: Record<string, Shape> = {
    first: { make: (r) => split(r), real: at(0) },
    second: { make: (r) => split(r, 1), real: at(1) },
    join: { make: (r) => ({ 'Fn::Join': [':', ['pre', split(r, 1)]] }), real: (s) => `pre:${at(1)(s)}` },
    sub: { make: (r) => ({ 'Fn::Sub': ['h=${X}', { X: split(r, 1) }] }), real: (s) => `h=${at(1)(s)}` },
    conditional: { make: (r) => ({ 'Fn::If': ['Yes', split(r, 1), 'z'] }), real: at(1) },
    rejoined: { make: (r) => ({ 'Fn::Join': ['+', { 'Fn::Split': ['-', r] }] }), real: (s) => s.replace('-', '+') },
    encoded: { make: (r) => ({ 'Fn::Base64': split(r, 1) }), real: (s) => Buffer.from(at(1)(s)).toString('base64') },
  };
  const WHOLE: Record<string, Shape> = {
    whole: { make: (r) => r, real: (s) => s },
    joined: { make: (r) => ({ 'Fn::Join': ['/', ['x', r]] }), real: (s) => `x/${s}` },
    head: { make: (r) => split(r), real: at(0) },
  };
  CUTS['uncut'] = WHOLE['whole']!;
  CUTS['uncutJoined'] = WHOLE['joined']!;
  interface Kind {
    resources: (note: string) => Record<string, unknown>;
    levels: string[][];
    read: unknown;
    /** What the read returns for the secret. */
    serve: (secret: string) => string;
    shapes: Record<string, Shape>;
    never: (secret: string) => string[];
  }
  const second = (s: string): string[] => [at(1)(s)];
  const both = (s: string): string[] => s.split('-');
  const withProducer = (value: unknown, cr = true) => (note: string): Record<string, unknown> => ({
    ...(cr && { C: custom({ Note: note }) }),
    P: parameter(value, cr ? {} : { Description: note }),
  });
  const token = attr('C', 'Secret');
  const url = (s: string): string => `https://h/${at(1)(s)}/x`;
  const KINDS: Record<string, Kind> = {
    customResource: { resources: (n) => ({ C: custom({ Note: n }) }), levels: [['C']], read: token, serve: (s) => s, shapes: CUTS, never: both },
    accessKey: { resources: (n) => ({ C: { Type: 'AWS::IAM::AccessKey', Properties: { UserName: `u-${n}` } } }), levels: [['C']], read: attr('C', 'SecretAccessKey'), serve: (s) => s, shapes: CUTS, never: both },
    chained: { resources: withProducer(split(token, 1)), levels: [['C'], ['P']], read: attr('P'), serve: at(1), shapes: { whole: WHOLE['whole']!, joined: WHOLE['joined']! }, never: second },
    aliasCustom: { resources: withProducer(split(token, 1)), levels: [['C'], ['P']], read: attr('P', 'Alias'), serve: at(1), shapes: { whole: WHOLE['whole']!, joined: WHOLE['joined']! }, never: second },
    urlCustom: { resources: withProducer(split(token, 1)), levels: [['C'], ['P']], read: attr('P', 'Url'), serve: url, shapes: { whole: WHOLE['whole']!, joined: WHOLE['joined']! }, never: second },
    chainedReference: { resources: withProducer(split(TOKEN, 1), false), levels: [['P']], read: attr('P'), serve: at(1), shapes: { whole: WHOLE['whole']!, joined: WHOLE['joined']! }, never: second },
    aliasNoEcho: { resources: withProducer(split({ Ref: 'Np' }, 1), false), levels: [['P']], read: attr('P', 'Alias'), serve: at(1), shapes: { whole: WHOLE['whole']!, joined: WHOLE['joined']! }, never: second },
    urlNoEcho: { resources: withProducer(split({ Ref: 'Np' }, 1), false), levels: [['P']], read: attr('P', 'Url'), serve: url, shapes: { whole: WHOLE['whole']!, joined: WHOLE['joined']! }, never: second },
    aliasReference: { resources: withProducer(split(TOKEN, 1), false), levels: [['P']], read: attr('P', 'Alias'), serve: at(1), shapes: { whole: WHOLE['whole']!, joined: WHOLE['joined']! }, never: second },
    urlReference: { resources: withProducer(split(TOKEN, 1), false), levels: [['P']], read: attr('P', 'Url'), serve: url, shapes: { whole: WHOLE['whole']!, joined: WHOLE['joined']! }, never: second },
  };
  const message = (error: unknown): string => {
    const texts: string[] = [];
    for (let at = error as Error | undefined; at; at = at.cause as Error | undefined) texts.push(at.message);
    return `ERR ${texts.join(' <- ')}`;
  };

  function start(kind: Kind, shape: Shape, secret = HELD) {
    const held = { secret };
    H.secrets.set('s-a', secret);
    const options: { parameters: Record<string, string>; noRollback?: boolean } = { parameters: { Np: secret } };
    const e = engine([...kind.levels, ['Bad'], ['R'], ['Z']], {
      options,
      noEchoOf: (id) => (id === 'C' ? ['Secret', 'SecretAccessKey'] : []),
      attributesOf: (id, props) => {
        if (id === 'C') return { Secret: held.secret, SecretAccessKey: held.secret, Data: 'open-text' };
        if (id !== 'P') return {};
        return { Alias: props['Value'], Url: `https://h/${String(props['Value'])}/x` };
      },
      // A new access key is a new resource.
      idOf: (id, props) => `param-${id}${String(props['UserName'] ?? '')}`,
    });
    const template = (note = 'a', over: { reader?: unknown; extra?: Record<string, unknown>; last?: string } = {}): CloudFormationTemplate => ({
      Parameters: { Np: { Type: 'String', NoEcho: true } },
      Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
      Resources: {
        ...kind.resources(note),
        R: parameter(over.reader ?? shape.make(kind.read), over.extra),
        Z: parameter(attr('R'), over.last === undefined ? {} : { Description: over.last }),
      },
      Outputs: { O: { Value: shape.make(kind.read), Export: { Name: 'shared' } }, Through: { Value: attr('R') } },
    }) as never;
    const run = async (t: CloudFormationTemplate, fail: string[] = []): Promise<unknown> => {
      e.ops.length = 0;
      e.written.length = 0;
      H.lines.length = 0;
      return e.deploy(t, fail).catch(message);
    };
    const move = (to: string): void => {
      held.secret = to;
      H.secrets.set('s-a', to);
      options.parameters = { Np: to };
    };
    /** The deploy that sends the reader of a moved secret, which AWS refuses. */
    const refuse = async (id: string): Promise<unknown> => {
      const result = await run(template('b'), [id]);
      // A rotation behind a public edit reaches the readers in the next deploy.
      return /^ERR/.test(String(result)) ? result : run(template('b'), [id]);
    };
    return { e, template, run, move, refuse, options };
  }

  /** The readers as an older cdkd recorded them; `producerMasked` false: their producer too. */
  const olderReaders = (e: Engine, producerMasked = true): void => {
    const { P: producer, C } = structuredClone(e.state().resources);
    writeInTheClear(e, { ...(C && { C: C.properties }), R: e.sent.get('R')!, Z: e.sent.get('Z')! });
    e.mutate(({ resources }) => {
      if (C !== undefined) resources['C'] = C;
      if (producer === undefined) return;
      resources['P'] = producer;
      if (producerMasked) return;
      const value = String(e.sent.get('P')!['Value']);
      for (const bag of [producer.attributes!, producer.observedProperties!]) {
        Object.assign(bag, { Alias: value, Url: `https://h/${value}/x` });
      }
      delete producer.observedMaskedLeaves;
    });
  };

  const masked = (e: Engine): void => {
    const { R, Z } = e.state().resources;
    for (const record of [R!, Z!]) {
      expect(record.properties['Value']).toBe('***');
      expect(record.attributes!['Value']).toBe('***');
    }
  };
  for (const name of ['aliasNoEcho', 'urlNoEcho', 'aliasReference', 'urlReference']) {
    it(`cdkd diff reads no producer beyond main's one read of a NoEcho one, unchanged: ${name}`, async () => {
      const { e, template, run } = start(KINDS[name]!, WHOLE['whole']!);
      await run(template());
      const reads: string[] = [];
      const base = e.provider as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const counted = Object.fromEntries(
        Object.entries(base).map(([key, call]) => [
          key,
          async (...args: unknown[]) => {
            reads.push(`${key} ${(args[0] as { logicalId: string }).logicalId}`);
            return call(...args);
          },
        ])
      );
      const healer = createReadOnlyAttributeHealerFactory({
        getProvider: () => counted as never,
        inRegion: (_region, fn) => fn(),
      })('stack', 'us-east-1');
      const { changes } = await diffOf(e, template(), { Np: HELD }, healer);
      expect([...changes.values()].map((c) => c.changeType)).toEqual(['NO_CHANGE', 'NO_CHANGE', 'NO_CHANGE']);
      expect(reads).toEqual(name.endsWith('NoEcho') ? ['import P'] : []);
    });
  }

  describe('a new readback of a producer that holds a piece', () => {
    const PLAIN = at(1)(HELD);
    const produced = async (): Promise<Engine> => {
      const { e, template, run } = start(KINDS['aliasCustom']!, WHOLE['whole']!);
      await run(template());
      expect(e.state().resources['P']!.derivedSecretLeaves).toEqual([['Value']]);
      return e;
    };
    const registryOf = (e: Engine): never =>
      ({ getProviderFor: () => ({ provider: e.provider, provisionedBy: 'sdk' }), getProvider: () => e.provider, shouldSkipResource: () => false }) as never;
    const isMasked = (bag: Record<string, unknown> | undefined): void => {
      expect(bag).toMatchObject({ Value: '***', Alias: '***' });
      expect(JSON.stringify(bag)).not.toContain(PLAIN);
    };

    it('is masked by cdkd import', async () => {
      const e = await produced();
      const state = structuredClone(e.state());
      delete state.resources['P']!.observedProperties;
      delete state.resources['P']!.observedMaskedLeaves;
      await captureObservedForImportedResources(state, registryOf(e), getLogger() as never, new ObservedBaselineRefusals(new Set()), new Set(['P']), new Set(), null, { only: new Set(['P']) });
      isMasked(state.resources['P']!.observedProperties);
    });

    it('is masked by cdkd state refresh-observed', async () => {
      const e = await produced();
      e.mutate(({ resources }) => {
        delete resources['P']!.observedProperties;
        delete resources['P']!.observedMaskedLeaves;
      });
      const locks = { acquireLock: async () => true, releaseLock: async () => undefined, getLockInfo: async () => null };
      await refreshObservedForStack('stack', 'us-east-1', e.backend as never, locks as never, registryOf(e), { dryRun: false, logger: getLogger() as never });
      isMasked(e.state().resources['P']!.observedProperties);
    });

    it('is masked in the baseline of cdkd drift where a list moved', async () => {
      const e = await produced();
      const record: ResourceState = {
        ...e.state().resources['P']!,
        observedProperties: { Value: '***', Copies: ['x', '***'] },
        observedMaskedLeaves: [['Copies', 1]],
      };
      const live = { Value: PLAIN, Copies: [PLAIN, 'x'] };
      const baseline = maskMarkedNoEchoBaseline(structuredClone(live), record, true, live);
      expect(baseline).toEqual({ Value: '***', Copies: ['***', 'x'] });
    });
  });

  for (const name of ['chainedReference', 'aliasReference', 'urlReference']) {
    it(`a rotation after a record without versions reaches the reader: ${name}`, async () => {
      const { e, template, run, move } = start(KINDS[name]!, WHOLE['whole']!);
      await run(template());
      e.mutate(({ resources }) => {
        delete resources['P']!.referenceProvenance;
      });
      move(MOVED);
      await run(template('b'));
      await run(template('b'));
      expect(e.sent.get('R')!['Value']).toBe(KINDS[name]!.serve(MOVED));
      expect(await run(template('b')).then(() => e.ops)).toEqual([]);
    });
  }

  for (const rounds of [1, 2]) {
    it(`a create-only reader left behind ${rounds} time(s) is named, not replaced`, async () => {
      const { e, template, run, move, options } = start(KINDS['customResource']!, WHOLE['head']!);
      options.noRollback = true;
      const named = (note: string): CloudFormationTemplate => {
        const t = structuredClone(template(note)) as unknown as { Resources: Record<string, unknown> };
        t.Resources['Bad'] = parameter(note);
        t.Resources['R'] = parameter('open', { Name: split(attr('C', 'Secret')) });
        return t as never;
      };
      await run(named('a'));
      move(MOVED);
      for (let i = 0; i < rounds; i += 1) expect(String(await run(named(`b${i}`), ['Bad']))).toMatch(/^ERR/);
      for (const ops of [['update Bad'], []]) {
        const result = await run(named(`b${rounds - 1}`));
        expect(String(result)).not.toMatch(/^ERR/);
        expect(e.ops).toEqual(ops);
        expect(H.lines.join('\n')).toContain('R: Name is create-only and reads a secret through another resource');
      }
    });
  }

  describe('a masked attribute read again from AWS', () => {
    const read = async (over: Partial<ResourceState>, name = 'Alias', live = 'text-of-aws'): Promise<unknown> => {
      const record = {
        physicalId: 'param-P',
        resourceType: 'AWS::SSM::Parameter',
        properties: { Type: 'String', Value: '***' },
        attributes: { [name]: '***' },
        derivedSecretLeaves: [['Value']],
        ...over,
      } as unknown as ResourceState;
      const context = {
        template: { Resources: { P: { Type: record.resourceType, Properties: {} } } },
        resources: { P: record },
        recordedSecretValues: new Map(),
        attributeHealer: async () => ({ kind: 'read', attributes: { [name]: live } }),
      } as never as ResolverContext;
      return new IntrinsicFunctionResolver('us-east-1').resolve(attr('P', name), context);
    };
    it('is served where it was composed around a piece', async () => {
      expect(await read({})).toBe('text-of-aws');
    });
    it('is served where a create-only property is the physical ID', async () => {
      for (const resourceType of ['AWS::SSM::Parameter', 'Custom::Named']) {
        const over = { resourceType, properties: { Name: '***' }, derivedSecretLeaves: undefined };
        expect(await read(over, 'Name', 'param-P'), resourceType).toBe('param-P');
      }
    });
    for (const [title, over, name] of [
      ['a record that holds no piece', { derivedSecretLeaves: undefined }],
      ['an attribute the resource declared NoEcho', { noEchoAttributeNames: ['Alias'] }],
      ['a record that holds a NoEcho value', { noEchoLeaves: [['Value']] }],
      ['an attribute that repeats a property', {}, 'Value'],
      ['an attribute that repeats a create-only property', { properties: { Name: '***' }, derivedSecretLeaves: [['Name']] }, 'Name'],
      ['an output of a nested stack', { resourceType: 'AWS::CloudFormation::Stack' }],
      ['a credential AWS returns once', { resourceType: 'AWS::IAM::AccessKey' }, 'SecretAccessKey'],
    ] as [string, Partial<ResourceState>, string?][]) {
      it(`is not served for ${title}`, async () => {
        expect(await read(over, name)).toBe('***');
      });
    }
  });

  it('a piece records no reference a NoEcho parameter is part of', async () => {
    const outcomes: string[] = [];
    for (const name of ['hidden-secret-name', 'qj']) {
      for (const cut of [true, false]) {
        const { e, template, run, options } = start(KINDS['aliasReference']!, WHOLE['whole']!);
        H.secrets.set(name, HELD);
        options.parameters = { Np: name };
        const t = template() as unknown as { Resources: Record<string, unknown> };
        const reference = { 'Fn::Sub': '{{resolve:secretsmanager:${Np}}}' };
        t.Resources['P'] = parameter(cut ? split(reference, 1) : reference);
        const result = await run(t as never);
        outcomes.push(`${name} ${cut ? 'piece' : 'whole'}: ${/^ERR .*assembled from a secret value/.test(String(result)) ? 'refused' : 'sent'}, ${JSON.stringify(e.written).includes(`secretsmanager:${name}`) ? 'recorded' : 'not recorded'}`);
      }
    }
    expect(outcomes).toEqual([
      'hidden-secret-name piece: refused, not recorded',
      'hidden-secret-name whole: refused, not recorded',
      'qj piece: sent, not recorded',
      'qj whole: sent, recorded',
    ]);
  });

  it('a literal mask beside a public attribute is sent as the template spells it', async () => {
    const { e, template, run } = start(KINDS['customResource']!, WHOLE['whole']!);
    const over = { 'Fn::Join': ['+', { 'Fn::Split': ['-', { 'Fn::Sub': 'a-***-${C.Data}' }] }] };
    await run(template('a', { reader: over }));
    expect(e.sent.get('R')!['Value']).toBe('a+***+open+text');
  });

  it('a piece under another attribute name is masked from 4 characters on', async () => {
    for (const [piece, stored] of [['qzx', 'qzx'], ['qzxw', '***']] as const) {
      const { e, template, run } = start(KINDS['aliasCustom']!, WHOLE['whole']!, `CCRRTTPPLL-${piece}`);
      await run(template());
      const { P } = e.state().resources;
      expect(P!.properties['Value']).toBe('***');
      expect(P!.attributes!['Alias']).toBe(stored);
    }
  });

  for (const [kindName, kind] of Object.entries(KINDS)) {
    for (const [shapeName, shape] of Object.entries(kind.shapes)) {
      const title = `${kindName} / ${shapeName}`;
      const real = (secret: string): string => shape.real(kind.serve(secret));
      const spellings = (...secrets: string[]): string[] => secrets.flatMap(kind.never);

      it(`create: masked in every record, output and line: ${title}`, async () => {
        const { e, template, run } = start(kind, shape);
        const result = await run(template());
        expect(e.sent.get('R')!['Value']).toBe(real(HELD));
        expect(e.sent.get('Z')!['Value']).toBe(real(HELD));
        expect(leaks(e, spellings(HELD), result)).toEqual([]);
        masked(e);
        expect(e.state().outputs).toEqual({ O: '***', Through: '***', shared: '***' });
      });

      it(`unchanged: sends nothing: ${title}`, async () => {
        const { e, template, run } = start(kind, shape);
        await run(template());
        for (let i = 0; i < 2; i += 1) {
          const result = await run(template());
          expect(e.ops, String(result)).toEqual([]);
          expect(String(result)).not.toMatch(/^ERR/);
          expect(leaks(e, spellings(HELD), result)).toEqual([]);
          masked(e);
        }
        const { changes } = await diffOf(e, template(), { Np: HELD });
        expect([...changes.values()].filter((c) => c.changeType !== 'NO_CHANGE').map((c) => c.logicalId)).toEqual([]);
      });

      it(`another cut in the template is sent or refused, never unchanged: ${title}`, async () => {
        const { e, template, run } = start(kind, shape);
        await run(template());
        const reader = { 'Fn::Join': ['', ['new-', shape.make(kind.read)]] };
        const { changes } = await diffOf(e, template('a', { reader }), { Np: HELD });
        expect(changes.get('R')!.changeType).toBe('UPDATE');
        e.sent.clear();
        const result = await run(template('a', { reader }));
        const sent = e.sent.get('R')?.['Value'];
        if (/Reference|NoEcho/.test(kindName)) expect(sent, String(result)).toBe(`new-${real(HELD)}`);
        if (sent === undefined) {
          expect(String(result)).toMatch(/ERR (Cannot create, replace or update a resource that needs a credential|.*NoEcho|.*masked)/);
        } else {
          expect(sent).toBe(`new-${real(HELD)}`);
        }
        expect(leaks(e, spellings(HELD), result)).toEqual([]);
      });

      it(`a producer that returns another value sends the reader, masked: ${title}`, async () => {
        const { e, template, run, move } = start(kind, shape);
        await run(template());
        move(MOVED);
        const result = await run(template('b'));
        expect(leaks(e, spellings(HELD, MOVED), result)).toEqual([]);
        // No plan sees a rotation behind a public edit, so the reader's own mark sends it next time.
        if (!kindName.endsWith('Reference')) expect(e.sent.get('R')!['Value'], String(result)).toBe(real(MOVED));
        const next = await run(template('b'));
        if (!kindName.endsWith('Reference')) expect(e.ops, String(next)).toEqual([]);
        for (const id of ['R', 'Z']) expect(e.sent.get(id)!['Value'], `${id} ${String(next)}`).toBe(real(MOVED));
        expect(leaks(e, spellings(HELD, MOVED), next)).toEqual([]);
        masked(e);
        await run(template('b'));
        expect(e.ops).toEqual([]);
      });

      for (const refused of ['R', 'Z']) {
        it(`${refused} refused without a rollback is sent again or named, never unchanged: ${title}`, async () => {
          const { e, template, run, move, refuse, options } = start(kind, shape);
          await run(template());
          move(MOVED);
          options.noRollback = true;
          expect(String(await refuse(refused))).toMatch(/^ERR/);
          const retried = await run(template('b'));
          expect(leaks(e, spellings(HELD, MOVED), retried)).toEqual([]);
          let supply = 'b';
          if (e.sent.get(refused)!['Value'] !== real(MOVED)) {
            supply = 'c';
            const how = kindName === 'accessKey' ? 'change its Serial' : 'change a property of ';
            const named = new RegExp(`^${refused}: Value was not sent: .*${how}`);
            for (const again of [false, true]) {
              const result = again ? ((H.lines.length = 0), await run(template('b'))) : retried;
              expect(String(result)).not.toMatch(/^ERR/);
              expect(H.lines.some((text) => named.test(text))).toBe(true);
            }
            const supplied = await run(template('c'));
            expect(String(supplied)).not.toMatch(/^ERR/);
          }
          for (const id of ['R', 'Z']) expect(e.sent.get(id)!['Value'], id).toBe(real(MOVED));
          masked(e);
          const again = await run(template(supply));
          expect(e.ops, String(again)).toEqual([]);
          expect(String(again)).not.toMatch(/^ERR/);
        });

        it(`${refused} refused and rolled back: what was not put back is named, the rest is quiet: ${title}`, async () => {
          const { e, template, run, move, refuse } = start(kind, shape);
          await run(template());
          move(MOVED);
          expect(String(await refuse(refused))).toMatch(/^ERR/);
          const holds = (id: string): boolean => {
            const text = JSON.stringify(e.sent.get(id) ?? {});
            return text.includes(real(MOVED)) || spellings(MOVED).some((spelling) => text.includes(spelling));
          };
          const behind = ['P', 'R', 'Z'].filter(holds);
          H.lines.length = 0;
          const result = await run(template());
          expect(leaks(e, spellings(HELD, MOVED), result)).toEqual([]);
          expect(String(result)).not.toMatch(/^ERR/);
          if (!H.lines.some((text) => text.includes(' was not sent: '))) {
            const value = real(behind.length > 0 ? MOVED : HELD);
            for (const id of ['R', 'Z']) expect(e.sent.get(id)!['Value'], id).toBe(value);
            return;
          }
          // Only a custom resource cannot supply its value again.
          expect(H.lines.join('\n')).toContain('was not sent: cdkd cannot read C.Secret again');
          const supplied = await run(template('c'));
          expect(String(supplied)).not.toMatch(/^ERR/);
          for (const id of ['R', 'Z']) expect(e.sent.get(id)!['Value'], id).toBe(real(MOVED));
          await run(template('c'));
          expect(e.ops).toEqual([]);
        });
      }

      it(`failed creates and updates leave no trace: ${title}`, async () => {
        const { e, template, run, move, refuse } = start(kind, shape);
        for (const fail of ['R', 'Z']) {
          const result = await run(template(), [fail]);
          expect(String(result)).toMatch(/^ERR/);
          expect(leaks(e, spellings(HELD), result)).toEqual([]);
        }
        const created = await run(template());
        expect(leaks(e, spellings(HELD), created)).toEqual([]);
        move(MOVED);
        for (const fail of ['R', 'Z']) {
          const result = await refuse(fail);
          expect(String(result)).toMatch(/^ERR/);
          expect(leaks(e, spellings(HELD, MOVED), result)).toEqual([]);
        }
        const retried = await run(template('b'));
        expect(e.sent.get('R')!['Value'], String(retried)).toBe(real(MOVED));
        expect(leaks(e, spellings(HELD, MOVED), retried)).toEqual([]);
      });

      for (const producerMasked of kindName.endsWith('Reference') ? [false, true] : [true]) {
        it(`a record an older cdkd wrote in the clear is never sent the mask: ${producerMasked ? '' : 'its producer too, '}${title}`, async () => {
          const { e, template, run, move } = start(kind, shape);
          await run(template());
          olderReaders(e, producerMasked);
          const result = await run(template());
          expect(e.ops, String(result)).toEqual([]);
          if (kindName.endsWith('Reference') || kindName.endsWith('NoEcho')) {
            expect(String(result)).not.toMatch(/^ERR/);
            return;
          }
          expect(String(result)).toMatch(/ERR (Cannot create, replace or update a resource that needs a credential|.*NoEcho|.*masked)/);
          move(MOVED);
          const repaired = await run(template('b'));
          expect(e.sent.get('R')!['Value'], String(repaired)).toBe(real(MOVED));
          masked(e);
          await run(template('b'));
          expect(e.ops).toEqual([]);
        });
      }

      it(`cdkd drift compares nothing of it and prints nothing of it: ${title}`, async () => {
        const { e, template, run } = start(kind, shape);
        await run(template());
        H.lines.length = 0;
        const registry = { getProvider: () => e.provider, getProviderFor: () => ({ provider: e.provider, provisionedBy: 'sdk' }), shouldSkipResource: () => false, hasProvider: () => true };
        const report = await runDriftForStack(
          'stack', 'us-east-1', e.backend as never, registry as never, {} as never,
          (async () => undefined) as never, 'repair', () => undefined as never, {} as never, (async () => ({ unreadableWriterStacks: [], writers: [] })) as never
        );
        // IAM returns no secret key to a later read; the rig's readback does.
        const outcomes = report.outcomes.filter((o) => kindName !== 'accessKey' || !('logicalId' in o) || o.logicalId !== 'C');
        expect(outcomes.filter((o) => o.kind === 'drifted')).toEqual([]);
        expect(leaks({ ...e, written: [JSON.stringify(outcomes)] }, spellings(HELD), undefined)).toEqual([]);
      });

      it(`a nested stack parameter: ${title}`, async () => {
        const child = engine([['K']]);
        const childTemplate = { Parameters: { In: { Type: 'String' } }, Resources: { K: parameter({ Ref: 'In' }) } } as never;
        const seen: string[] = [];
        const runChild = async (type: string, props: Record<string, unknown>): Promise<void> => {
          if (type !== 'AWS::CloudFormation::Stack') return;
          const bag = getCurrentResourceSecrets();
          const classes = passedParameterClassesOf(bag);
          child.configure({
            parameters: props['Parameters'],
            ...(bag && carriesInheritedRedaction(bag) && { inheritedSecrets: bag }),
            inheritedReferenceProvenance: snapshotPassProvenance(bag),
            ...(classes && { passedParameterClasses: classes }),
            passedNoEchoParameters: passedNoEchoParametersOf(bag),
            parentStackInfo: { parentStack: 'stack', parentLogicalId: 'Child', parentRegion: 'us-east-1' },
          });
          await child.deploy(childTemplate);
          seen.push(...leaks(child, spellings(HELD), undefined));
        };
        H.secrets.set('s-a', HELD);
        const parent = engine([...kind.levels, ['Child']], {
          options: { parameters: { Np: HELD } },
          noEchoOf: (id) => (id === 'C' ? ['Secret', 'SecretAccessKey'] : []),
          attributesOf: (id, props) => id === 'C' ? { Secret: HELD, SecretAccessKey: HELD } : id === 'P' ? { Alias: props['Value'], Url: `https://h/${String(props['Value'])}/x` } : {},
          onCreate: runChild,
          onUpdate: runChild,
        });
        const template = {
          Parameters: { Np: { Type: 'String', NoEcho: true } },
          Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
          Resources: {
            ...kind.resources('a'),
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'https://example.com/t.json', Parameters: { In: shape.make(kind.read) } } },
          },
        } as never;
        const result = await parent.deploy(template);
        expect(child.sent.get('K')!['Value']).toBe(real(HELD));
        expect(child.state().resources['K']!.properties['Value']).toBe('***');
        expect(seen).toEqual([]);
        expect(leaks(parent, spellings(HELD), result)).toEqual([]);
        parent.ops.length = 0;
        const again = await parent.deploy(template).catch(message);
        expect(parent.ops, String(again)).toEqual([]);
      });

      it(`an importer in another stack never gets the mask: ${title}`, async () => {
        const { e, template, run } = start(kind, shape);
        await run(template());
        const consumer = engine([['K']], { exports: { shared: (e.state().outputs as Record<string, unknown>)['shared'] } });
        const outcome = await consumer.deploy(stack({ K: parameter({ 'Fn::Select': [1, { 'Fn::Split': ['-', { 'Fn::ImportValue': 'shared' }] }] }) })).catch(message);
        expect(consumer.sent.get('K'), String(outcome)).toBeUndefined();
        expect(String(outcome)).toMatch(/NoEcho|masked/);
        expect(leaks(consumer, spellings(HELD), outcome)).toEqual([]);
      });

      it(`cdkd scrub and cdkd import store nothing of it: ${title}`, async () => {
        const { e, template, run } = start(kind, shape);
        await run(template());
        const imported = structuredClone(e.state());
        const { R } = imported.resources;
        R!.properties = structuredClone(template().Resources['R']!.Properties!);
        R!.attributes = {};
        delete R!.observedProperties;
        H.lines.length = 0;
        const outcome = await resolveImportedProperties(imported, structuredClone(template()), 'us-east-1', {} as never, getLogger()).catch(message);
        expect(leaks({ ...e, written: [JSON.stringify(imported)] }, spellings(HELD), outcome)).toEqual([]);
        if (kindName.endsWith('NoEcho')) return;
        olderReaders(e);
        const held = structuredClone(e.state());
        let saved: StackState | undefined;
        await scrubStack(
          { stackName: 'stack', template: structuredClone(template()) } as never,
          'us-east-1',
          {
            getState: async () => ({ state: structuredClone(held), etag: 'e' }),
            saveState: async (_s: string, _r: string, s: StackState) => {
              saved = structuredClone(s);
              return 'e2';
            },
            purgeNoncurrentVersions: async () => undefined,
            listStacks: async () => [],
          } as never,
          { acquireLockWithRetry: async () => undefined, releaseLock: async () => undefined, listRetiringExports: async () => undefined } as never,
          { dryRun: false, logger: getLogger() } as never
        ).catch((error: unknown) => H.lines.push(message(error)));
        expect(saved?.resources['R']?.properties['Value'], H.lines.slice(-3).join(' ')).toBe('***');
        expect(JSON.stringify(saved?.resources['R'])).not.toContain(real(HELD));
        e.mutate((state) => {
          state.resources = structuredClone(saved!.resources);
        });
        const after = await run(template());
        expect(String(after)).not.toMatch(/^ERR/);
        expect(e.ops).toEqual([]);
      });
    }
  }

  const SERVICE = 'arn:aws:lambda:us-east-1:123456789012:function:handler';
  const PUBLIC: Record<string, string> = { serviceToken: SERVICE, region: 'us-east-1', templateText: 'plain-template-text' };
  const READS: Record<string, Shape> = {
    joined: WHOLE['joined']!,
    piece: { make: (r) => split(r), real: at(0) },
  };
  for (const [name, value] of Object.entries(PUBLIC)) {
    for (const [readName, shape] of Object.entries(READS)) {
      it(`public Data of a NoEcho response stays readable: ${name} / ${readName}`, async () => {
        const e = engine([['C'], ['R']], {
          noEchoOf: () => ['Data', 'Secret'],
          attributesOf: (id) => (id === 'C' ? { Data: value, Secret: HELD } : {}),
        });
        await e.deploy(stack({ C: custom({ Plain: 'plain-template-text' }), R: parameter(shape.make(attr('C', 'Data'))) }));
        expect(e.state().resources['R']!.properties['Value']).toBe(shape.real(value));
      });
    }
  }

  it.each(Object.entries({ whole: WHOLE['whole']!, ...READS }))(
    'an attribute that repeats a public property stays readable and unchanged: %s',
    async (_name, shape) => {
      const e = engine([['C'], ['R']], {
        noEchoOf: (id) => (id === 'C' ? ['Secret'] : []),
        attributesOf: (id) => (id === 'C' ? { Secret: HELD } : {}),
      });
      const template = stack({ C: custom({ Plain: 'plain-template-text' }), R: parameter(shape.make(attr('C', 'Plain'))) });
      for (const ops of [['create C', 'create R'], []]) {
        e.ops.length = 0;
        await e.deploy(template);
        expect(e.ops).toEqual(ops);
        expect(e.state().resources['R']!.properties['Value']).toBe(shape.real('plain-template-text'));
      }
    }
  );

  const BESIDE: Record<string, { sub: string; vars?: Record<string, unknown>; part: unknown; text: string }> = {
    literal: { sub: 'lit', part: 'lit', text: 'lit' },
    region: { sub: '${AWS::Region}', part: { Ref: 'AWS::Region' }, text: 'us-east-1' },
    stackName: { sub: '${AWS::StackName}', part: { Ref: 'AWS::StackName' }, text: 'stack' },
    publicParameter: { sub: '${Pub}', part: { Ref: 'Pub' }, text: 'pub-text' },
    resource: { sub: '${Q}', part: { Ref: 'Q' }, text: 'param-Q' },
    attribute: { sub: '${Q.Type}', part: attr('Q', 'Type'), text: 'String' },
    variable: { sub: '${V}', vars: { V: { Ref: 'AWS::Region' } }, part: { 'Fn::Sub': ['${V}', { V: { Ref: 'AWS::Region' } }] }, text: 'us-east-1' },
  };
  const SECRETS: Record<string, string> = { plain: HELD, holdsDelimiter: 'CCRRTT|WWQQSS', inPublicText: 'st', oneLetter: 't' };
  const besides = Object.entries(BESIDE).flatMap(([text, beside]) =>
    ['before', 'after', 'between'].flatMap((place) =>
      ['Fn::Sub', 'Fn::Join'].flatMap((spelling) =>
        Object.entries(SECRETS).flatMap(([held, secret]) =>
          (['cdkd', 'main'] as const).map((writer) => ({ text, beside, place, spelling, held, secret, writer }))
        )
      )
    )
  );
  it.each(besides)(
    'text $place the attribute, $text in $spelling, secret $held, recorded by $writer: unchanged',
    async ({ beside, place, spelling, held, secret, writer }) => {
      const e = engine([['C', 'Q'], ['R']], {
        options: { parameters: { Pub: 'pub-text' } },
        noEchoOf: (id) => (id === 'C' ? ['Secret'] : []),
        attributesOf: (id) => (id === 'C' ? { Secret: secret } : {}),
      });
      const around = (own: unknown, read: unknown): unknown[] =>
        place === 'before' ? [own, read] : place === 'after' ? [read, own] : [read, own, read];
      const source =
        spelling === 'Fn::Join'
          ? { 'Fn::Join': ['|', around(beside.part, attr('C', 'Secret'))] }
          : { 'Fn::Sub': beside.vars ? [around(beside.sub, '${C.Secret}').join('|'), beside.vars] : around(beside.sub, '${C.Secret}').join('|') };
      const at = place === 'before' ? 0 : 1;
      const template = {
        ...(stack({
          C: custom(),
          Q: parameter('q'),
          R: parameter({ 'Fn::Select': [at, { 'Fn::Split': ['|', source] }] }),
        }, { O: { Value: { 'Fn::Select': [at, { 'Fn::Split': ['|', source] }] } } }) as object),
        Parameters: { Pub: { Type: 'String' } },
      } as never;
      const sent = around(beside.text, secret).join('|').split('|')[at]!;
      const known = held === 'plain' || (held === 'holdsDelimiter' && place === 'before');
      await e.deploy(template);
      expect(e.sent.get('R')!['Value']).toBe(sent);
      if (known) expect(e.state().resources['R']!.properties['Value']).toBe(beside.text);
      if (sent !== beside.text) expect(e.state().resources['R']!.properties['Value']).toBe('***');
      const output = e.state().outputs['O'];
      expect(['***', ...(sent === beside.text ? [sent] : [])]).toContain(output);
      if (writer === 'main') {
        // main records the piece of such a secret in the clear.
        if (sent !== beside.text) return;
        const { C } = structuredClone(e.state().resources);
        writeInTheClear(e, { C: C!.properties, Q: e.sent.get('Q')!, R: e.sent.get('R')! });
        e.mutate(({ resources }) => void (resources['C'] = C!));
      }
      for (let i = 0; i < 2; i += 1) {
        e.ops.length = 0;
        const result = await e.deploy(template).catch(message);
        expect(String(result)).not.toMatch(/^ERR/);
        expect(e.ops).toEqual([]);
        if (sent !== beside.text) expect(e.state().outputs['O']).toBe('***');
      }
      const { changes } = await diffOf(e, template, { Pub: 'pub-text' });
      expect(changes.get('R')!.changeType).toBe('NO_CHANGE');
    }
  );

  const NESTED: Record<string, unknown> = {
    listMember: { 'Fn::Select': [1, attr('C', 'List')] },
    subRead: { 'Fn::Select': [1, { 'Fn::Split': ['-', { 'Fn::Sub': '${C.Secret}' }] }] },
    splitBeforeText: { 'Fn::Select': [1, { 'Fn::Split': ['-', { 'Fn::Sub': 'pre-${C.Secret}' }] }] },
  };
  for (const [name, read] of Object.entries(NESTED)) {
    it(`other spellings of the read: ${name}`, async () => {
      const e = engine([['C'], ['R']], {
        noEchoOf: () => ['Secret', 'List'],
        attributesOf: (id) => (id === 'C' ? { Secret: HELD, List: HELD.split('-') } : {}),
      });
      const template = stack({ C: custom(), R: parameter(read) });
      const result = await e.deploy(template);
      expect(leaks(e, HELD.split('-'), result)).toEqual([]);
      expect(e.state().resources['R']!.properties['Value']).toBe('***');
      e.ops.length = 0;
      await e.deploy(template);
      expect(e.ops).toEqual([]);
    });
  }

  it.each([
    ['Fn::Sub', (text: string): unknown => ({ 'Fn::Sub': `${text}-\${C.Secret}` })],
    ['Fn::Join', (text: string): unknown => ({ 'Fn::Join': ['-', [text, attr('C', 'Secret')]] })],
  ])('text before the attribute stays readable and unchanged: %s', async (_name, source) => {
    const e = engine([['C'], ['R']], { noEchoOf: () => ['Secret'], attributesOf: (id) => (id === 'C' ? { Secret: HELD } : {}) });
    const of = (text: string): CloudFormationTemplate => stack({ C: custom(), R: parameter(split(source(text))) });
    await e.deploy(of('pre'));
    expect(e.state().resources['R']!.properties['Value']).toBe('pre');
    e.ops.length = 0;
    await e.deploy(of('pre'));
    expect(e.ops).toEqual([]);
    expect(await e.deploy(of('post')).catch(message)).toMatch(/NoEcho/);
    expect(e.ops).toEqual([]);
  });

  it('text before a repeated attribute stays readable too', async () => {
    const e = engine([['P'], ['R']]);
    const template = stack({ P: parameter(split(TOKEN)), R: parameter(split({ 'Fn::Sub': 'pre-${P.Value}' })) });
    for (const ops of [['create P', 'create R'], []]) {
      e.ops.length = 0;
      await e.deploy(template);
      expect(e.ops).toEqual(ops);
      expect(e.state().resources['R']!.properties['Value']).toBe('pre');
    }
  });

  const PIECES: Record<string, unknown> = { reference: TOKEN, noEcho: { Ref: 'Np' }, customResource: token };
  for (const [source, secret] of Object.entries(PIECES)) {
    it.each(['Alias', 'Url'])(`an output alone reads %s: ${source}`, async (name) => {
      const e = engine([['C'], ['P']], {
        options: { parameters: { Np: HELD } },
        noEchoOf: (id) => (id === 'C' ? ['Secret'] : []),
        attributesOf: (id, props) =>
          id === 'C' ? { Secret: HELD } : { Alias: props['Value'], Url: `https://h/${String(props['Value'])}/x` },
      });
      H.secrets.set('s-a', HELD);
      const template = {
        ...(stack({ C: custom(), P: parameter(split(secret, 1)) }, { O: { Value: attr('P', name) } }) as object),
        Parameters: { Np: { Type: 'String', NoEcho: true } },
      } as never;
      for (const ops of [['create C', 'create P'], []]) {
        e.ops.length = 0;
        const result = await e.deploy(template);
        expect(e.ops).toEqual(ops);
        expect(e.state().outputs).toEqual({ O: '***' });
        expect(leaks(e, [at(1)(HELD)], result)).toEqual([]);
      }
    });
  }

  it.each(['Alias', 'Url'])('an unchanged reader of %s costs no read of its producer', async (name) => {
    const e = engine([['P'], ['R']], {
      attributesOf: (_id, props) => ({ Alias: props['Value'], Url: `https://h/${String(props['Value'])}/x` }),
    });
    const template = stack({ P: parameter(split(TOKEN, 1)), R: parameter(attr('P', name)) });
    H.secrets.set('s-a', HELD);
    await e.deploy(template);
    const provider = e.provider as Record<'readCurrentState' | 'getAttribute', () => unknown>;
    const reads = [vi.spyOn(provider, 'readCurrentState'), vi.spyOn(provider, 'getAttribute')];
    e.ops.length = 0;
    await e.deploy(template);
    expect(e.ops).toEqual([]);
    for (const read of reads) expect(read).not.toHaveBeenCalled();
  });

  it("the resource's own name stays public where a piece spells it", async () => {
    const e = engine([['P'], ['R']], {
      attributesOf: (id) => (id === 'P' ? { Arn: 'arn:aws:ssm:us-east-1:123456789012:parameter/param-P', Alias: 'param-P' } : {}),
    });
    H.secrets.set('s-a', 'CCRRTTPPLL-param-P');
    const template = stack({
      P: parameter({ 'Fn::Join': ['-', ['param', { 'Fn::Select': [2, { 'Fn::Split': ['-', TOKEN] }] }]] }),
      R: parameter(attr('P', 'Arn')),
    });
    await e.deploy(template);
    expect(e.state().resources['R']!.properties['Value']).toBe('arn:aws:ssm:us-east-1:123456789012:parameter/param-P');
    e.ops.length = 0;
    await e.deploy(template);
    expect(e.ops).toEqual([]);
  });
});
