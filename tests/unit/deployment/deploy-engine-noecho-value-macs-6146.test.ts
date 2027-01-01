/**
 * go-to-k/cdkd#6146, through the real `DeployEngine` / `DiffCalculator` /
 * resolver: a write-only property a `NoEcho` parameter feeds is re-sent only
 * when the value changed, decided by a KMS MAC of the value it was last sent.
 * KMS is a local HMAC double, so the MACs are real MACs of what the engine
 * asks for.
 */
import { createHmac } from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const logs = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const record =
    (level: string) =>
    (...args: unknown[]): void => {
      logs.push(`${level} ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`);
    };
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(record('debug')),
    info: vi.fn(record('info')),
    warn: vi.fn(record('warn')),
    error: vi.fn(record('error')),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

/** The KMS double: HMAC-SHA256 under a local key, or a scripted failure. */
const kms = vi.hoisted(() => ({
  constructed: 0,
  calls: [] as Array<{ KeyId: string; Message: Uint8Array }>,
  keyArn: 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555',
  secret: 'local-hmac-key-6146',
  fail: undefined as undefined | { name: string; message: string },
  /** Fail every call from this 0-based index on, not the ones before it. */
  failFrom: undefined as number | undefined,
  delayMs: 0,
}));
vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  const { createHmac: hmac } = await import('node:crypto');
  class FakeKMSClient {
    constructor(_config?: unknown) {
      kms.constructed++;
    }
    async send(command: { input: { KeyId: string; Message: Uint8Array } }): Promise<unknown> {
      kms.calls.push(command.input);
      if (kms.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, kms.delayMs));
      if (kms.failFrom !== undefined && kms.calls.length > kms.failFrom) {
        throw Object.assign(new Error('slow down'), { name: 'ThrottlingException' });
      }
      if (kms.fail !== undefined) {
        throw Object.assign(new Error(kms.fail.message), { name: kms.fail.name });
      }
      return {
        KeyId: kms.keyArn,
        Mac: new Uint8Array(hmac('sha256', kms.secret).update(command.input.Message).digest()),
      };
    }
    destroy(): void {}
  }
  return { ...actual, KMSClient: FakeKMSClient };
});
const secretVersion = vi.hoisted(() => ({ id: 'a1b2c3d4-0000-1111-2222-333333333333' }));
const secretAnswer = vi.hoisted(
  () => async (): Promise<unknown> => ({
    SecretString: JSON.stringify({ queue: 'q-6146' }),
    VersionId: secretVersion.id,
  })
);
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FakeSecretsManagerClient {
    readonly config = { region: () => Promise.resolve('us-east-1') };
    constructor(_config?: unknown) {}
    send(): Promise<unknown> {
      return secretAnswer();
    }
    destroy(): void {}
  }
  return { ...actual, SecretsManagerClient: FakeSecretsManagerClient };
});
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = (region: string): Record<string, unknown> => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: () => secretAnswer(),
      config: { region: () => Promise.resolve(region) },
    },
    credentialConfig: {},
    withRegion: (target: string) => clients(target),
  });
  return { getAwsClients: () => clients('us-east-1') };
});
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: () => Promise.reject(new Error('DescribeType unavailable in this test')),
    })),
  };
});
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));
// go-to-k/cdkd#7270: a deploy finding no key creates it; here the creation is
// refused, so the run behaves as without a key.
const ensureKey = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../../../src/deployment/noecho-mac-key.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/noecho-mac-key.js')>();
  return {
    ...actual,
    ensureNoEchoMacKeyForDeploy: async () => {
      ensureKey.calls++;
      return { status: 'failed' as const };
    },
  };
});
// The REST API's schema declares `Body` write-only; every other type's lookup
// fails (DescribeType is unavailable here), which reads as unknown.
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: async (type: string) =>
      type === 'AWS::ApiGateway::RestApi' ? new Set(['Body', 'BodyS3Location']) : undefined,
  };
});

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { maskedPropertyFingerprint } from '../../../src/deployment/masked-property-fingerprints.js';
import {
  formatNoEchoMac,
  noEchoMacBinding,
  noEchoMacMessage,
} from '../../../src/deployment/noecho-value-macs.js';
import { previewNoEchoMacChanges } from '../../../src/cli/commands/diff-recursive/noecho-macs.js';
import type { CloudFormationTemplate, UpdateContext } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { stateSchemaVersionFor } from '../../../src/types/state.js';

const OLD = 'old-noecho-value-6146';
const NEW = 'new-noecho-value-6146';

beforeEach(() => {
  logs.length = 0;
  kms.constructed = 0;
  kms.calls.length = 0;
  ensureKey.calls = 0;
  kms.fail = undefined;
  kms.failFrom = undefined;
  kms.delayMs = 0;
  secretVersion.id = 'a1b2c3d4-0000-1111-2222-333333333333';
  kms.keyArn = 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555';
});

/** The MAC the engine stamps for `value` of parameter `Token` in stack `s`. */
function macOf(value: string, keyArn = kms.keyArn): string {
  const message = noEchoMacMessage(noEchoMacBinding(undefined, 's', 'us-east-1'), 'Token', value)!;
  return formatNoEchoMac({ keyArn, mac: createHmac('sha256', kms.secret).update(message).digest() });
}

interface Run {
  thrown: unknown;
  updated: string[];
  changed: Record<string, string[] | undefined>;
  noEchoOnly: Record<string, string[] | undefined>;
  changedAsWritten: Record<string, string[] | undefined>;
  saved: StackState | undefined;
}

async function deploy(opts: {
  state: StackState;
  template: CloudFormationTemplate;
  readBack?: Record<string, unknown>;
  /** The provider leaves these keys unsent (the #6140 stop-gap). */
  keep?: string[];
  levels?: string[][];
  /** The provider's update throws after sending (a later call of it failed). */
  updateFails?: boolean;
  /** go-to-k/cdkd#7270: a `--dry-run` plans and provisions nothing. */
  dryRun?: boolean;
  /** The provider's update refuses as unsupported (the engine replaces). */
  updateUnsupported?: boolean;
  noRollback?: boolean;
}): Promise<Run> {
  const levels = opts.levels ?? [['R']];
  const changed: Record<string, string[] | undefined> = {};
  const noEchoOnly: Record<string, string[] | undefined> = {};
  const changedAsWritten: Record<string, string[] | undefined> = {};
  const updated: string[] = [];
  let saved: StackState | undefined;
  const provider = {
    create: vi.fn(async () => ({ physicalId: 'created', attributes: {} })),
    update: vi.fn(
      async (
        id: string,
        pid: string,
        _t: string,
        _p: Record<string, unknown>,
        _prev: Record<string, unknown>,
        context?: UpdateContext
      ) => {
        updated.push(id);
        changed[id] = context?.changedProperties && [...context.changedProperties].sort();
        noEchoOnly[id] =
          context?.noEchoOnlyChangedProperties && [...context.noEchoOnlyChangedProperties].sort();
        changedAsWritten[id] =
          context?.changedAsWritten && [...context.changedAsWritten].sort();
        for (const key of opts.keep ?? []) context?.keptNoEchoOnlyProperty?.(key);
        if (opts.updateUnsupported === true) {
          throw Object.assign(new Error('no update handler'), { name: 'UnsupportedActionException' });
        }
        if (opts.updateFails === true) {
          throw Object.assign(new Error('UpdateRestApi failed after the put'), { name: 'BadRequestException' });
        }
        return { physicalId: pid, attributes: {} };
      }
    ),
    delete: vi.fn(),
    getAttribute: vi.fn(),
    readCurrentState: vi.fn(async () => opts.readBack),
  };
  const engine = new DeployEngine(
    {
      getState: vi.fn(async () => ({ state: structuredClone(opts.state), etag: 'e0' })),
      saveState: vi.fn(async (_n: string, _r: string, state: StackState) => {
        saved = structuredClone(state);
        return 'etag';
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn(),
      popRollbackJournalSegment: vi.fn(),
      deleteRollbackJournal: vi.fn(),
    } as never,
    { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn() } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue(levels),
      getDirectDependencies: vi.fn((_g: unknown, id: string) =>
        levels.findIndex((l) => l.includes(id)) > 0 ? levels[0]! : []
      ),
    } as never,
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    {
      dryRun: opts.dryRun === true,
      forceStatefulRecreation: true,
      captureObservedState: false,
      ...(opts.noRollback === true && { noRollback: true }),
    },
    'us-east-1'
  );
  let thrown: unknown;
  await engine.deploy('s', opts.template).catch((e: unknown) => {
    thrown = e;
  });
  return { thrown, updated, changed, noEchoOnly, changedAsWritten, saved };
}

const stateOf = (resources: Record<string, ResourceState>): StackState =>
  ({ version: 16, stackName: 's', region: 'us-east-1', resources, outputs: {}, lastModified: 0 }) as StackState;

const VALUE_TEMPLATE = { Ref: 'Token' };
const template = (value: string, description = 'd', extra: Record<string, unknown> = {}): CloudFormationTemplate =>
  ({
    Parameters: { Token: { Type: 'String', NoEcho: true, Default: value } },
    Resources: {
      R: {
        Type: 'AWS::SSM::Parameter',
        Properties: { Name: '/p/r', Type: 'String', Value: VALUE_TEMPLATE, Description: description, ...extra },
      },
    },
  }) as CloudFormationTemplate;

/** A record whose Value was last sent `sent` (its MAC), `undefined` for none. */
const record = (macs?: Record<string, string>, extra: Partial<ResourceState> = {}): ResourceState =>
  ({
    physicalId: '/p/r',
    resourceType: 'AWS::SSM::Parameter',
    properties: { Name: '/p/r', Type: 'String', Value: '***', Description: 'd' },
    attributes: {},
    dependencies: [],
    noEchoLeaves: [['Value']],
    maskedPropertyFingerprints: { Value: maskedPropertyFingerprint(VALUE_TEMPLATE) },
    ...(macs !== undefined && { noEchoValueMacs: { Value: macs } }),
    ...extra,
  }) as ResourceState;

/** No log line carries a value or a MAC, whatever the verdict. */
function expectNoValueOrMacLogged(...macs: string[]): void {
  const text = logs.join('\n');
  for (const needle of [OLD, NEW, ...macs.map((mac) => mac.slice(mac.lastIndexOf(':') + 1))]) {
    expect(text).not.toContain(needle);
  }
}

describe('NoEcho value MACs on the UPDATE arm (go-to-k/cdkd#6146)', () => {
  it('a write-only value whose MAC matches is not re-sent, and nothing moved', async () => {
    const run = await deploy({ state: stateOf({ R: record({ Token: macOf(OLD) }) }), template: template(OLD) });
    expect(run.thrown).toBeUndefined();
    expect(run.updated).toEqual([]);
    expect(logs.some((l) => l.includes('re-sending'))).toBe(false);
    // One GenerateMac for the one NoEcho parameter, by alias.
    expect(kms.calls.map((c) => c.KeyId)).toEqual(['alias/cdkd-noecho-mac']);
    expectNoValueOrMacLogged(macOf(OLD));
  });

  it('a value whose MAC differs is sent as a change, never a NoEcho-only one, and the new MAC is stamped', async () => {
    const run = await deploy({ state: stateOf({ R: record({ Token: macOf(OLD) }) }), template: template(NEW) });
    expect(run.thrown).toBeUndefined();
    expect(run.updated).toEqual(['R']);
    expect(run.changed['R']).toEqual(['Value']);
    expect(run.noEchoOnly['R']).toEqual([]);
    expect(run.changedAsWritten['R']).toEqual(['Value']);
    expect(run.saved?.resources['R']?.noEchoValueMacs).toEqual({ Value: { Token: macOf(NEW) } });
    expect(logs.some((l) => l.includes('changed since the last deploy'))).toBe(true);
    // The proven change replaces the "cannot tell" re-send line (both polarities:
    // the no-MAC case below prints it).
    expect(logs.some((l) => l.includes('re-sending Value, fed by a NoEcho parameter'))).toBe(false);
    expectNoValueOrMacLogged(macOf(OLD), macOf(NEW));
  });

  it('beside another change, a type that reads nothing back re-sends the key as before (the MAC needs a readback saying AWS does not report it)', async () => {
    const run = await deploy({
      state: stateOf({ R: record({ Token: macOf(OLD) }) }),
      template: template(OLD, 'd2'),
    });
    expect(run.thrown).toBeUndefined();
    expect(run.updated).toEqual(['R']);
    expect(run.changed['R']).toEqual(['Description', 'Value']);
    expect(run.noEchoOnly['R']).toEqual(['Value']);
    // Re-sent with today's value: the MAC is restamped, equal to the old one.
    expect(run.saved?.resources['R']?.noEchoValueMacs).toEqual({ Value: { Token: macOf(OLD) } });
  });

  it('no MAC on the record: re-sent once, then stamped, and the next deploy skips it', async () => {
    const first = await deploy({ state: stateOf({ R: record() }), template: template(OLD) });
    expect(first.updated).toEqual(['R']);
    expect(logs.some((l) => l.includes('re-sending Value, fed by a NoEcho parameter'))).toBe(true);
    expect(first.noEchoOnly['R']).toEqual(['Value']);
    expect(first.changedAsWritten['R']).toEqual([]);
    expect(first.saved?.resources['R']?.noEchoValueMacs).toEqual({ Value: { Token: macOf(OLD) } });
    const second = await deploy({ state: first.saved!, template: template(OLD) });
    expect(second.thrown).toBeUndefined();
    expect(second.updated).toEqual([]);
  });

  it('a MAC from another key (a re-created key) is no MAC: re-sent once', async () => {
    const stale = macOf(OLD, 'arn:aws:kms:us-east-1:123456789012:key/99999999-0000-0000-0000-000000000000');
    const run = await deploy({ state: stateOf({ R: record({ Token: stale }) }), template: template(OLD) });
    expect(run.updated).toEqual(['R']);
    expect(run.noEchoOnly['R']).toEqual(['Value']);
    expect(run.saved?.resources['R']?.noEchoValueMacs).toEqual({ Value: { Token: macOf(OLD) } });
  });

  it('a template edit inside the masked leaf is sent whatever the MAC says (fingerprint bound)', async () => {
    const run = await deploy({
      state: stateOf({ R: record({ Token: macOf(OLD) }) }),
      template: {
        ...template(OLD),
        Resources: {
          R: {
            Type: 'AWS::SSM::Parameter',
            Properties: {
              Name: '/p/r',
              Type: 'String',
              Value: { 'Fn::Join': ['', ['x-', { Ref: 'Token' }]] },
              Description: 'd',
            },
          },
        },
      } as CloudFormationTemplate,
    });
    expect(run.updated).toEqual(['R']);
    expect(run.changed['R']).toEqual(['Value']);
  });

  it.each([
    ['the permission is missing', 'AccessDeniedException', 'info'],
    ['KMS throttles', 'ThrottlingException', 'info'],
  ])('%s: behaves as before, logs only the error name, stamps nothing', async (_l, name, level) => {
    // The error MESSAGE carries the plaintext: it must never be logged.
    kms.fail = { name, message: `kms said ${OLD}` };
    const run = await deploy({ state: stateOf({ R: record({ Token: macOf(OLD) }) }), template: template(OLD) });
    expect(run.thrown).toBeUndefined();
    expect(run.updated).toEqual(['R']);
    expect(run.noEchoOnly['R']).toEqual(['Value']);
    expect(run.saved?.resources['R']?.noEchoValueMacs).toBeUndefined();
    const line = logs.find((l) => l.includes('NoEcho value MACs'));
    expect(line?.startsWith(level)).toBe(true);
    expect(line).toContain(name);
    expect(ensureKey.calls).toBe(0);
    // One failed call, never one per parameter or resource.
    expect(kms.calls).toHaveLength(1);
    expectNoValueOrMacLogged(macOf(OLD));
    expect(logs.some((l) => l.includes('kms said'))).toBe(false);
  });

  it('the key is missing and cannot be created: behaves as before, stamps nothing, one creation attempt', async () => {
    kms.fail = { name: 'NotFoundException', message: `kms said ${OLD}` };
    const run = await deploy({ state: stateOf({ R: record({ Token: macOf(OLD) }) }), template: template(OLD) });
    expect(run.thrown).toBeUndefined();
    expect(run.updated).toEqual(['R']);
    expect(run.noEchoOnly['R']).toEqual(['Value']);
    expect(run.saved?.resources['R']?.noEchoValueMacs).toBeUndefined();
    // The update's round finds no key and asks for it once; the refusal
    // leaves no MACs and no second GenerateMac.
    expect(ensureKey.calls).toBe(1);
    expect(kms.calls).toHaveLength(1);
    expectNoValueOrMacLogged(macOf(OLD));
    expect(logs.some((l) => l.includes('kms said'))).toBe(false);
  });

  it('a --dry-run finding no key creates none (go-to-k/cdkd#7270)', async () => {
    kms.fail = { name: 'NotFoundException', message: 'x' };
    const run = await deploy({
      state: stateOf({ R: record({ Token: macOf(OLD) }) }),
      template: template(NEW),
      dryRun: true,
    });
    expect(run.thrown).toBeUndefined();
    expect(run.updated).toEqual([]);
    expect(ensureKey.calls).toBe(0);
  });

  it('a key the provider left unsent keeps its previous MAC entry', async () => {
    // No verdict (a MAC from another key), so Value is NoEcho-only and the
    // provider keeps it unsent: the entry describing what AWS holds stays.
    const stale = macOf(OLD, 'arn:aws:kms:us-east-1:123456789012:key/99999999-0000-0000-0000-000000000000');
    const kept = await deploy({
      state: stateOf({ R: record({ Token: stale }) }),
      template: template(NEW),
      keep: ['Value'],
    });
    expect(kept.noEchoOnly['R']).toEqual(['Value']);
    expect(kept.saved?.resources['R']?.noEchoValueMacs).toEqual({ Value: { Token: stale } });
    // A differing MAC makes Value a change, not NoEcho-only: the keep is ignored.
    const sent = await deploy({
      state: stateOf({ R: record({ Token: macOf(OLD) }) }),
      template: template(NEW),
      keep: ['Value'],
    });
    expect(sent.noEchoOnly['R']).toEqual([]);
    expect(sent.saved?.resources['R']?.noEchoValueMacs).toEqual({ Value: { Token: macOf(NEW) } });
  });

  it('an update that fails after sending the new value drops its MAC, so the next deploy re-sends', async () => {
    // AWS may now hold NEW, the record's MAC says OLD: a later deploy of OLD
    // must not match it and skip (the failed update left the value unknown).
    const failed = await deploy({
      state: stateOf({ R: record({ Token: macOf(OLD) }) }),
      template: template(NEW),
      updateFails: true,
      noRollback: true,
    });
    expect(failed.thrown).toBeDefined();
    expect(failed.updated).toEqual(['R']);
    expect(failed.saved?.resources['R']?.noEchoValueMacs?.['Value']).toBeUndefined();
    const next = await deploy({ state: failed.saved!, template: template(OLD) });
    expect(next.thrown).toBeUndefined();
    expect(next.updated).toEqual(['R']);
    expect(next.changed['R']).toContain('Value');
    // go-to-k/cdkd#9953: left unsent while unsettled, the value gets no MAC.
    const unsettled = { ...record(), unsettledProperties: ['Value'] };
    const unsent = await deploy({
      state: stateOf({ R: unsettled }),
      template: template(OLD),
      keep: ['Value'],
      readBack: { Type: 'String' },
    });
    expect(unsent.thrown).toBeUndefined();
    expect(unsent.updated).toEqual(['R']);
    expect(unsent.saved?.resources['R']?.noEchoValueMacs?.['Value']).toBeUndefined();
  });

  it('a literal in place of the parameter is a change of the template (go-to-k/cdkd#9953)', async () => {
    const t = template(OLD);
    (t.Resources['R']!.Properties as Record<string, unknown>)['Value'] = 'literal-9953';
    const run = await deploy({ state: stateOf({ R: record({ Token: macOf(OLD) }) }), template: t });
    expect(run.changedAsWritten['R']).toEqual(['Value']);
  });

  it('another parameter whose GenerateMac failed leaves a property reading only Token its verdict', async () => {
    kms.failFrom = 1; // Token is MAC'd first (sorted), Zed's call throttles
    const t = template(OLD);
    (t.Parameters as Record<string, unknown>)['Zed'] = { Type: 'String', NoEcho: true, Default: 'zed-6146' };
    const run = await deploy({ state: stateOf({ R: record({ Token: macOf(OLD) }) }), template: t });
    expect(run.thrown).toBeUndefined();
    expect(kms.calls).toHaveLength(2);
    expect(run.updated).toEqual([]);
    expect(logs.some((l) => l.includes('1 of 2 unavailable (ThrottlingException'))).toBe(true);
  });

  it('a run whose MACs failed still keeps an unsent key at its previous entry', async () => {
    kms.fail = { name: 'ThrottlingException', message: 'slow down' };
    const run = await deploy({
      state: stateOf({ R: record({ Token: macOf(OLD) }) }),
      template: template(OLD, 'd2'),
      keep: ['Value'],
    });
    expect(run.noEchoOnly['R']).toEqual(['Value']);
    expect(run.saved?.resources['R']?.noEchoValueMacs).toEqual({ Value: { Token: macOf(OLD) } });
  });

  it.each([
    ['a plain parameter', { 'Fn::Sub': '${Token}-${Plain}' }],
    ['a resource attribute', { 'Fn::Join': ['-', [{ Ref: 'Token' }, { 'Fn::GetAtt': ['Other', 'Arn'] }]] }],
    ['a condition', { 'Fn::If': ['Always', { Ref: 'Token' }, 'x'] }],
    [
      'a {{resolve:}} token joined into the same leaf',
      { 'Fn::Join': ['-', [{ Ref: 'Token' }, '{{resolve:secretsmanager:s6146:SecretString:queue::}}']] },
    ],
  ])('a matching MAC does not settle a key that also reads %s: re-sent as before', async (_l, value) => {
    const run = await deploy({
      levels: [['Other'], ['R']],
      state: stateOf({
        Other: { physicalId: 'o-1', resourceType: 'AWS::Test::Other', properties: {}, attributes: { Arn: 'arn:o' }, dependencies: [] } as ResourceState,
        R: record({ Token: macOf(OLD) }, { maskedPropertyFingerprints: { Value: maskedPropertyFingerprint(value) } }),
      }),
      template: {
        Parameters: {
          Token: { Type: 'String', NoEcho: true, Default: OLD },
          Plain: { Type: 'String', Default: 'plain-6146' },
        },
        Conditions: { Always: { 'Fn::Equals': ['a', 'a'] } },
        Resources: {
          Other: { Type: 'AWS::Test::Other', Properties: {} },
          R: { Type: 'AWS::SSM::Parameter', Properties: { Name: '/p/r', Type: 'String', Value: value, Description: 'd' } },
        },
      } as CloudFormationTemplate,
    });
    expect(run.thrown).toBeUndefined();
    expect(run.updated).toContain('R');
    expect(run.changed['R']).toContain('Value');
  });

  it('a create-only key fed by a NoEcho value is never sent in place, so it keeps its previous MAC', async () => {
    const NAME_TEMPLATE = { Ref: 'Token' };
    const run = await deploy({
      state: stateOf({
        R: {
          physicalId: 'p-1',
          resourceType: 'AWS::SSM::Parameter',
          properties: { Name: '***', Type: 'String', Value: 'v', Description: 'd' },
          attributes: {},
          dependencies: [],
          noEchoLeaves: [['Name']],
          maskedPropertyFingerprints: { Name: maskedPropertyFingerprint(NAME_TEMPLATE) },
          noEchoValueMacs: { Name: { Token: macOf(OLD) } },
        } as ResourceState,
      }),
      template: {
        Parameters: { Token: { Type: 'String', NoEcho: true, Default: NEW } },
        Resources: {
          R: {
            Type: 'AWS::SSM::Parameter',
            Properties: { Name: NAME_TEMPLATE, Type: 'String', Value: 'v', Description: 'd2' },
          },
        },
      } as CloudFormationTemplate,
    });
    expect(run.thrown).toBeUndefined();
    expect(run.updated).toEqual(['R']);
    expect(run.saved?.resources['R']?.physicalId).toBe('p-1');
    expect(run.saved?.resources['R']?.noEchoValueMacs).toEqual({ Name: { Token: macOf(OLD) } });
  });

  it('a CREATE stamps a MAC bound to the stack instance id, and the next deploy compares it', async () => {
    const empty = { ...stateOf({}), stackInstanceId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' } as StackState;
    const created = await deploy({ state: empty, template: template(OLD) });
    expect(created.thrown).toBeUndefined();
    const message = noEchoMacMessage(noEchoMacBinding('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 's', 'us-east-1'), 'Token', OLD)!;
    const expected = formatNoEchoMac({ keyArn: kms.keyArn, mac: createHmac('sha256', kms.secret).update(message).digest() });
    expect(created.saved?.stackInstanceId).toBe('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
    expect(created.saved?.resources['R']?.noEchoValueMacs).toEqual({ Value: { Token: expected } });
    // The legacy binding is a different MAC: the instance id is what binds it.
    expect(expected).not.toBe(macOf(OLD));
    const again = await deploy({ state: created.saved!, template: template(OLD) });
    expect(again.thrown).toBeUndefined();
    expect(again.updated).toEqual([]);
  });

  it('a slow KMS is waited for: the comparison and the save still see the MACs', async () => {
    kms.delayMs = 40;
    const run = await deploy({ state: stateOf({ R: record() }), template: template(OLD) });
    expect(run.saved?.resources['R']?.noEchoValueMacs).toEqual({ Value: { Token: macOf(OLD) } });
    const second = await deploy({ state: run.saved!, template: template(OLD) });
    expect(second.thrown).toBeUndefined();
    expect(second.updated).toEqual([]);
  });

  it('a NoEcho value reaching the property by another route than its own Ref is no verdict: re-sent', async () => {
    // `b` reads another resource's attribute holding the value in the clear
    // (a record no v11 binary rewrote): the MAC of Token says nothing about it.
    const CONFIG = { a: { Ref: 'Token' }, b: { 'Fn::GetAtt': ['Other', 'Echo'] } };
    const run = await deploy({
      levels: [['Other'], ['R']],
      state: stateOf({
        Other: {
          physicalId: 'o-1',
          resourceType: 'AWS::Test::Other',
          properties: { Seed: 's' },
          attributes: { Echo: OLD },
          dependencies: [],
        } as ResourceState,
        R: {
          physicalId: 'r-1',
          resourceType: 'AWS::Test::Thing',
          properties: { Config: { a: '***', b: '***' } },
          attributes: {},
          dependencies: ['Other'],
          noEchoLeaves: [['Config', 'a']],
          maskedPropertyFingerprints: { Config: maskedPropertyFingerprint(CONFIG) },
          noEchoValueMacs: { Config: { Token: macOf(OLD) } },
        } as ResourceState,
      }),
      template: {
        Parameters: { Token: { Type: 'String', NoEcho: true, Default: OLD } },
        Resources: {
          Other: { Type: 'AWS::Test::Other', Properties: { Seed: 's' } },
          R: { Type: 'AWS::Test::Thing', Properties: { Config: CONFIG } },
        },
      } as CloudFormationTemplate,
    });
    expect(run.thrown).toBeUndefined();
    expect(run.updated).toEqual(['R']);
    expect(run.noEchoOnly['R']).toEqual(['Config']);
  });

  it('a value AWS reports differently is sent whatever the MAC says (the readback decides a readable key)', async () => {
    const run = await deploy({
      state: stateOf({ R: record({ Token: macOf(OLD) }) }),
      template: template(OLD),
      readBack: { Name: '/p/r', Type: 'String', Value: 'drifted-6146', Description: 'd' },
    });
    expect(run.updated).toEqual(['R']);
    expect(run.changed['R']).toEqual(['Value']);
  });
});

describe('a stack with no NoEcho parameter (go-to-k/cdkd#6146 regression)', () => {
  it('builds no KMS client, calls no GenerateMac, and writes no MAC field', async () => {
    const run = await deploy({
      state: stateOf({
        R: {
          physicalId: '/p/r',
          resourceType: 'AWS::SSM::Parameter',
          properties: { Name: '/p/r', Type: 'String', Value: 'a' },
          attributes: {},
          dependencies: [],
        } as ResourceState,
      }),
      template: {
        Resources: {
          R: { Type: 'AWS::SSM::Parameter', Properties: { Name: '/p/r', Type: 'String', Value: 'b' } },
        },
      } as CloudFormationTemplate,
    });
    expect(run.updated).toEqual(['R']);
    expect(kms.constructed).toBe(0);
    expect(kms.calls).toHaveLength(0);
    expect(JSON.stringify(run.saved)).not.toContain('noEchoValueMacs');
  });

  it('a NoEcho parameter no resource reads builds no KMS client either', async () => {
    const run = await deploy({
      state: stateOf({
        R: {
          physicalId: '/p/r',
          resourceType: 'AWS::SSM::Parameter',
          properties: { Name: '/p/r', Type: 'String', Value: 'a' },
          attributes: {},
          dependencies: [],
        } as ResourceState,
      }),
      template: {
        Parameters: { Token: { Type: 'String', NoEcho: true, Default: OLD } },
        Resources: {
          R: { Type: 'AWS::SSM::Parameter', Properties: { Name: '/p/r', Type: 'String', Value: 'b' } },
        },
      } as CloudFormationTemplate,
    });
    expect(run.updated).toEqual(['R']);
    expect(kms.constructed).toBe(0);
  });
});

describe('a definition-bodied REST API fed by a NoEcho value (go-to-k/cdkd#6146 decision 2)', () => {
  const REF = '{{resolve:secretsmanager:s6146:SecretString:queue::}}';
  const BODY_TEMPLATE = { openapi: '3.0.1', info: { title: 't', version: '1' }, 'x-token': { Ref: 'Token' } };
  const apiTemplate = (value: string): CloudFormationTemplate =>
    ({
      Parameters: { Token: { Type: 'String', NoEcho: true, Default: value } },
      Resources: { R: { Type: 'AWS::ApiGateway::RestApi', Properties: { Body: BODY_TEMPLATE } } },
    }) as CloudFormationTemplate;
  const apiRecord = (macs?: Record<string, string>): ResourceState =>
    ({
      physicalId: 'api1',
      resourceType: 'AWS::ApiGateway::RestApi',
      properties: { Body: { openapi: '3.0.1', info: { title: 't', version: '1' }, 'x-token': '***' } },
      attributes: { RootResourceId: 'root1' },
      dependencies: [],
      noEchoLeaves: [['Body', 'x-token']],
      maskedPropertyFingerprints: { Body: maskedPropertyFingerprint(BODY_TEMPLATE) },
      provisionedBy: 'sdk',
      ...(macs !== undefined && { noEchoValueMacs: { Body: macs } }),
    }) as ResourceState;

  it('no MAC: the Body is NoEcho-only, so the provider keeps the stop-gap', async () => {
    const run = await deploy({ state: stateOf({ R: apiRecord() }), template: apiTemplate(OLD), keep: ['Body'] });
    expect(run.noEchoOnly['R']).toEqual(['Body']);
    // Kept unsent: no MAC is stamped, so the stop-gap stands until a Body put.
    expect(run.saved?.resources['R']?.noEchoValueMacs).toBeUndefined();
  });

  it('a matching MAC: no update at all, so no put', async () => {
    const run = await deploy({
      state: stateOf({ R: apiRecord({ Token: macOf(OLD) }) }),
      template: apiTemplate(OLD),
    });
    expect(run.thrown).toBeUndefined();
    expect(run.updated).toEqual([]);
  });

  it('a Body kept unsent and then replaced by the update-failure fallback is stamped: the create sent it', async () => {
    const run = await deploy({
      state: stateOf({ R: apiRecord() }),
      template: apiTemplate(OLD),
      keep: ['Body'],
      updateUnsupported: true,
    });
    expect(run.thrown).toBeUndefined();
    expect(run.saved?.resources['R']?.physicalId).toBe('created');
    expect(run.saved?.resources['R']?.noEchoValueMacs).toEqual({ Body: { Token: macOf(OLD) } });
  });

  it('beside another change (no readback), the schema-write-only Body is decided by its MAC', async () => {
    const withDescription = (value: string): CloudFormationTemplate => {
      const t = apiTemplate(value);
      (t.Resources['R']!.Properties as Record<string, unknown>)['Description'] = 'phase-2';
      return t;
    };
    const same = await deploy({ state: stateOf({ R: apiRecord({ Token: macOf(OLD) }) }), template: withDescription(OLD) });
    expect(same.thrown).toBeUndefined();
    expect(same.changed['R']).toEqual(['Description']);
    expect(same.noEchoOnly['R']).toEqual([]);
    const moved = await deploy({ state: stateOf({ R: apiRecord({ Token: macOf(OLD) }) }), template: withDescription(NEW) });
    expect(moved.thrown).toBeUndefined();
    expect(moved.changed['R']).toEqual(['Body', 'Description']);
    expect(moved.noEchoOnly['R']).toEqual([]);
  });

  it('a differing MAC: Body is a change, not NoEcho-only, so it is put', async () => {
    const run = await deploy({
      state: stateOf({ R: apiRecord({ Token: macOf(OLD) }) }),
      template: apiTemplate(NEW),
    });
    expect(run.changed['R']).toEqual(['Body']);
    expect(run.noEchoOnly['R']).toEqual([]);
  });

  it('a Body also holding an unchanged {{resolve:}} reference takes the same verdicts (the reference is compared as its token)', async () => {
    const withRef = { ...BODY_TEMPLATE, 'x-ref': REF };
    const t = (value: string): CloudFormationTemplate =>
      ({
        Parameters: { Token: { Type: 'String', NoEcho: true, Default: value } },
        Resources: { R: { Type: 'AWS::ApiGateway::RestApi', Properties: { Body: withRef } } },
      }) as CloudFormationTemplate;
    const r = (): ResourceState => {
      const base = apiRecord({ Token: macOf(OLD) });
      (base.properties['Body'] as Record<string, unknown>)['x-ref'] = REF;
      base.maskedPropertyFingerprints = { Body: maskedPropertyFingerprint(withRef) };
      return base;
    };
    const same = await deploy({ state: stateOf({ R: r() }), template: t(OLD) });
    expect(same.thrown).toBeUndefined();
    expect(same.updated).toEqual([]);
    const moved = await deploy({ state: stateOf({ R: r() }), template: t(NEW) });
    expect(moved.changed['R']).toEqual(['Body']);
    expect(moved.noEchoOnly['R']).toEqual([]);
    // A literal reference whose secret got a new version is still compared as
    // its token (CloudFormation does not re-send on a rotation): no update.
    secretVersion.id = 'ffffffff-0000-1111-2222-333333333333';
    const rotated = await deploy({ state: stateOf({ R: r() }), template: t(OLD) });
    expect(rotated.thrown).toBeUndefined();
    expect(rotated.updated).toEqual([]);
  });
});

describe('cdkd diff agrees with the deploy (go-to-k/cdkd#6146 parity)', () => {
  const sources = { parameters: new Set(['Token']) };
  const BODY = { openapi: '3.0.1', info: { title: 't', version: '1' }, 'x-token': { Ref: 'Token' } };
  const restTemplate = (value: string): CloudFormationTemplate =>
    ({
      Parameters: { Token: { Type: 'String', NoEcho: true, Default: value } },
      Resources: { R: { Type: 'AWS::ApiGateway::RestApi', Properties: { Body: BODY } } },
    }) as CloudFormationTemplate;
  const restRecord = (): ResourceState =>
    ({
      physicalId: 'api1',
      resourceType: 'AWS::ApiGateway::RestApi',
      properties: { Body: { openapi: '3.0.1', info: { title: 't', version: '1' }, 'x-token': '***' } },
      attributes: { RootResourceId: 'root1' },
      dependencies: [],
      noEchoLeaves: [['Body', 'x-token']],
      maskedPropertyFingerprints: { Body: maskedPropertyFingerprint(BODY) },
      provisionedBy: 'sdk',
    }) as ResourceState;
  const change = (type: string, key: string): ResourceChange =>
    ({
      logicalId: 'R',
      resourceType: type,
      changeType: 'NO_CHANGE',
      currentProperties: { [key]: '***' },
      desiredProperties: { [key]: '***' },
    }) as ResourceChange;
  const preview = async (
    state: StackState,
    value: string,
    tpl: CloudFormationTemplate,
    type: string,
    key: string,
    nestedChild = false
  ) => {
    const changes = new Map([['R', change(type, key)]]);
    const moved = await previewNoEchoMacChanges({
      changes,
      template: tpl,
      resources: state.resources,
      parameterValues: { Token: value },
      sources,
      nestedChild,
      stackName: 's',
      region: 'us-east-1',
      stackInstanceId: state.stackInstanceId,
      logger: { debug: () => undefined, info: () => undefined },
    });
    return { moved, change: changes.get('R')! };
  };

  it('what the deploy stamped, the diff compares: unchanged shows nothing, changed shows the property', async () => {
    const deployed = await deploy({ state: stateOf({ R: restRecord() }), template: restTemplate(OLD), keep: [] });
    expect(deployed.saved?.resources['R']?.noEchoValueMacs).toEqual({ Body: { Token: macOf(OLD) } });
    const unchanged = await preview(deployed.saved!, OLD, restTemplate(OLD), 'AWS::ApiGateway::RestApi', 'Body');
    expect(unchanged.moved).toEqual([]);
    expect(unchanged.change.changeType).toBe('NO_CHANGE');
    const changed = await preview(deployed.saved!, NEW, restTemplate(NEW), 'AWS::ApiGateway::RestApi', 'Body');
    expect(changed.moved).toEqual(['R.Body']);
    expect(changed.change.changeType).toBe('UPDATE');
    // And the deploy over the same state sends exactly that property.
    const redeploy = await deploy({ state: deployed.saved!, template: restTemplate(NEW) });
    expect(redeploy.thrown).toBeUndefined();
    expect(redeploy.changed['R']).toEqual(['Body']);
    expect(redeploy.noEchoOnly['R']).toEqual([]);
  });

  it('a readable key whose MAC differs: the diff claims nothing, as the deploy lets AWS decide it', async () => {
    // AWS already holds NEW (the readback says so): the deploy skips, so the
    // diff must not say "the deploy sends it".
    const state = stateOf({ R: record({ Token: macOf(OLD) }) });
    const shown = await preview(state, NEW, template(NEW), 'AWS::SSM::Parameter', 'Value');
    expect(shown.moved).toEqual([]);
    const run = await deploy({
      state,
      template: template(NEW),
      readBack: { Name: '/p/r', Type: 'String', Value: NEW, Description: 'd' },
    });
    expect(run.thrown).toBeUndefined();
    expect(run.updated).toEqual([]);
  });

  it('makes no KMS call when no record carries MACs, nor for a nested child', async () => {
    await preview(stateOf({ R: restRecord() }), NEW, restTemplate(NEW), 'AWS::ApiGateway::RestApi', 'Body');
    expect(kms.constructed).toBe(0);
    const withMacs = { ...restRecord(), noEchoValueMacs: { Body: { Token: macOf(OLD) } } } as ResourceState;
    await preview(stateOf({ R: withMacs }), NEW, restTemplate(NEW), 'AWS::ApiGateway::RestApi', 'Body', true);
    expect(kms.constructed).toBe(0);
  });
});

describe('a key that also reads resolved inputs settles only on a bound, equal, fully resolved input fingerprint (go-to-k/cdkd#6209)', () => {
  const ARN_1 = 'arn:aws:lambda:us-east-1:123456789012:function:f1';
  const ARN_2 = 'arn:aws:lambda:us-east-1:123456789012:function:f2';
  const uri = (arn: string): string =>
    `arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/${arn}/invocations`;
  const bodyOf = (target: string, attribute = 'Arn'): Record<string, unknown> => ({
    openapi: '3.0.1',
    info: { title: 't', version: '1' },
    'x-token': { Ref: 'Token' },
    paths: {
      '/a': {
        get: {
          'x-amazon-apigateway-integration': {
            uri: {
              'Fn::Sub': `arn:aws:apigateway:\${AWS::Region}:lambda:path/2015-03-31/functions/\${${target}.${attribute}}/invocations`,
            },
          },
        },
      },
    },
  });
  const BODY = bodyOf('Fn');
  const apiTemplate = (value: string, body: Record<string, unknown> = BODY): CloudFormationTemplate =>
    ({
      Parameters: { Token: { Type: 'String', NoEcho: true, Default: value } },
      Resources: {
        Fn: { Type: 'AWS::Lambda::Function', Properties: { FunctionName: 'f1' } },
        Thing: { Type: 'Custom::Thing', Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h' } },
        R: { Type: 'AWS::ApiGateway::RestApi', Properties: { Body: body } },
      },
    }) as CloudFormationTemplate;
  const LEVELS = [['Fn', 'Thing'], ['R']];
  const fnRecord = (arn: string): ResourceState =>
    ({
      physicalId: 'f1',
      resourceType: 'AWS::Lambda::Function',
      properties: { FunctionName: 'f1' },
      attributes: { Arn: arn },
      dependencies: [],
    }) as ResourceState;
  const thingRecord = (): ResourceState =>
    ({
      physicalId: 'thing1',
      resourceType: 'Custom::Thing',
      properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h' },
      attributes: { Arn: ARN_1 },
      dependencies: [],
    }) as ResourceState;
  const apiRecord = (body: Record<string, unknown> = BODY): ResourceState =>
    ({
      physicalId: 'api1',
      resourceType: 'AWS::ApiGateway::RestApi',
      properties: {
        Body: {
          openapi: '3.0.1',
          info: { title: 't', version: '1' },
          'x-token': '***',
          paths: { '/a': { get: { 'x-amazon-apigateway-integration': { uri: uri(ARN_1) } } } },
        },
      },
      attributes: { RootResourceId: 'root1' },
      dependencies: ['Fn', 'Thing'],
      noEchoLeaves: [['Body', 'x-token']],
      maskedPropertyFingerprints: { Body: maskedPropertyFingerprint(body) },
      provisionedBy: 'sdk',
    }) as ResourceState;
  const initial = (body: Record<string, unknown> = BODY): StackState =>
    stateOf({ Fn: fnRecord(ARN_1), Thing: thingRecord(), R: apiRecord(body) });

  /** The first deploy: no MAC yet, so the Body is sent (the provider puts it) and stamped. */
  async function stamped(body: Record<string, unknown> = BODY): Promise<StackState> {
    const run = await deploy({ state: initial(body), template: apiTemplate(OLD, body), levels: LEVELS });
    expect(run.thrown).toBeUndefined();
    expect(run.noEchoOnly['R']).toEqual(['Body']);
    return run.saved!;
  }
  const entryOf = (state: StackState) =>
    (state.resources['R']!.noEchoValueMacs as Record<string, Record<string, unknown>>)['Body']!;

  it('stamps the input fingerprint beside the MAC, as an object no older reader counts', async () => {
    const saved = await stamped();
    const entry = entryOf(saved);
    expect(entry['Token']).toBe(macOf(OLD));
    const binding = entry['cdkd:inputs'] as { fingerprint: string };
    expect(typeof binding).toBe('object');
    expect(binding.fingerprint).toMatch(/^inputs-sha256:[0-9a-f]{64}\+sha256:[0-9a-f]{64}$/);
    // It is the same fingerprint the masked-property skip records.
    expect(binding.fingerprint).toBe(saved.resources['R']!.maskedPropertyInputFingerprints?.['Body']);
    // An older cdkd reads only the string members: exactly the MACs.
    expect(Object.values(entry).filter((v) => typeof v === 'string')).toEqual([macOf(OLD)]);
    // The version the backend stamps for it (the engine hands its own).
    expect(stateSchemaVersionFor(saved)).toBe(17);
    expectNoValueOrMacLogged(macOf(OLD));
  });

  it('an unchanged NoEcho value and an unchanged GetAtt: no update, so no put and no stop-gap', async () => {
    const saved = await stamped();
    logs.length = 0;
    const run = await deploy({ state: saved, template: apiTemplate(OLD), levels: LEVELS });
    expect(run.thrown).toBeUndefined();
    expect(run.updated).toEqual([]);
    expect(logs.some((l) => l.includes('also read a value their MACs do not cover'))).toBe(false);
    expectNoValueOrMacLogged(macOf(OLD));
  });

  it('the GetAtt target changed: the Body is put as a change', async () => {
    const saved = await stamped();
    saved.resources['Fn'] = fnRecord(ARN_2);
    const run = await deploy({ state: saved, template: apiTemplate(OLD), levels: LEVELS });
    expect(run.thrown).toBeUndefined();
    expect(run.updated).toEqual(['R']);
    expect(run.changed['R']).toEqual(['Body']);
    expect(run.noEchoOnly['R']).toEqual([]);
    // The new send is stamped with the new inputs.
    const before = (entryOf(saved)['cdkd:inputs'] as { fingerprint: string }).fingerprint;
    const after = (entryOf(run.saved!)['cdkd:inputs'] as { fingerprint: string }).fingerprint;
    expect(after).not.toBe(before);
  });

  it('the NoEcho value changed: the Body is put as a change', async () => {
    const saved = await stamped();
    const run = await deploy({ state: saved, template: apiTemplate(NEW), levels: LEVELS });
    expect(run.thrown).toBeUndefined();
    expect(run.changed['R']).toEqual(['Body']);
    expect(run.noEchoOnly['R']).toEqual([]);
    expect(entryOf(run.saved!)['Token']).toBe(macOf(NEW));
  });

  it('the GetAtt moved behind a re-baselined input fingerprint: the binding does not match, so the stop-gap stands as before', async () => {
    // The GetAtt shares the masked leaf with the NoEcho value, so the
    // recorded bag cannot show it moved: only a fingerprint can.
    const body = {
      openapi: '3.0.1',
      info: { title: 't', version: '1' },
      'x-token': { 'Fn::Join': ['', [{ Ref: 'Token' }, '|', { 'Fn::GetAtt': ['Fn', 'Arn'] }]] },
    };
    const state = initial(body);
    state.resources['R']!.properties = { Body: { openapi: '3.0.1', info: { title: 't', version: '1' }, 'x-token': '***' } };
    const first = await deploy({ state, template: apiTemplate(OLD, body), levels: LEVELS });
    expect(first.noEchoOnly['R']).toEqual(['Body']);
    const saved = first.saved!;
    expect('cdkd:inputs' in entryOf(saved)).toBe(true);
    // Control: unmoved, the joined GetAtt settles like the separate one.
    const settled = await deploy({ state: saved, template: apiTemplate(OLD, body), levels: LEVELS });
    expect(settled.thrown).toBeUndefined();
    expect(settled.updated).toEqual([]);
    // The masked-property skip's own entry is unbound (an older writer), so
    // the deploy re-baselines it to today's inputs and sees nothing moved.
    delete saved.resources['R']!.maskedPropertyInputFingerprints;
    saved.resources['Fn'] = fnRecord(ARN_2);
    const run = await deploy({ state: saved, template: apiTemplate(OLD, body), levels: LEVELS, keep: ['Body'] });
    expect(run.thrown).toBeUndefined();
    expect(run.changed['R']).toEqual(['Body']);
    expect(run.noEchoOnly['R']).toEqual(['Body']);
    expect(logs.some((l) => l.includes('also read a value their MACs do not cover'))).toBe(true);
    // Kept unsent: the entry is carried with the binding of the deploy that sent it.
    expect(entryOf(run.saved!)).toEqual(entryOf(saved));
  });

  it.each([
    ['no binding (an entry an older cdkd wrote)', (entry: Record<string, unknown>) => delete entry['cdkd:inputs']],
    ['a binding of other inputs', (entry: Record<string, unknown>) => {
      entry['cdkd:inputs'] = { fingerprint: `inputs-sha256:${'0'.repeat(64)}+sha256:${'0'.repeat(64)}` };
    }],
    ['a malformed binding', (entry: Record<string, unknown>) => {
      entry['cdkd:inputs'] = 'inputs-sha256:not-an-object';
    }],
  ])('%s: compared as without a MAC (the stop-gap)', async (_label, edit) => {
    const saved = await stamped();
    edit(entryOf(saved));
    const run = await deploy({ state: saved, template: apiTemplate(OLD), levels: LEVELS, keep: ['Body'] });
    expect(run.thrown).toBeUndefined();
    expect(run.noEchoOnly['R']).toEqual(['Body']);
  });

  it('an input kept as written (a custom resource attribute) is no proof: no binding, and the stop-gap stands', async () => {
    const body = bodyOf('Thing');
    const saved = await stamped(body);
    expect(entryOf(saved)['Token']).toBe(macOf(OLD));
    expect('cdkd:inputs' in entryOf(saved)).toBe(false);
    const run = await deploy({ state: saved, template: apiTemplate(OLD, body), levels: LEVELS, keep: ['Body'] });
    expect(run.thrown).toBeUndefined();
    expect(run.noEchoOnly['R']).toEqual(['Body']);
  });

  it('a template whose text holds the NoEcho value as a literal gets no binding (the fingerprint is refused)', async () => {
    const body = { ...BODY, 'x-literal': OLD };
    const state = initial(body);
    (state.resources['R']!.properties['Body'] as Record<string, unknown>)['x-literal'] = '***';
    const run = await deploy({ state, template: apiTemplate(OLD, body), levels: LEVELS });
    expect(run.thrown).toBeUndefined();
    const entry = entryOf(run.saved!);
    expect(entry['Token']).toBe(macOf(OLD));
    expect('cdkd:inputs' in entry).toBe(false);
    expect(JSON.stringify(run.saved)).not.toContain(OLD);
  });

  it('an RDS-style write-only key beside a resource attribute is re-sent once, then settles', async () => {
    const value = { 'Fn::Join': ['', [{ Ref: 'Token' }, '@', { 'Fn::GetAtt': ['Fn', 'Arn'] }]] };
    const t = (v: string): CloudFormationTemplate =>
      ({
        Parameters: { Token: { Type: 'String', NoEcho: true, Default: v } },
        Resources: {
          Fn: { Type: 'AWS::Lambda::Function', Properties: { FunctionName: 'f1' } },
          R: { Type: 'AWS::SSM::Parameter', Properties: { Name: '/p/r', Type: 'String', Value: value, Description: 'd' } },
        },
      }) as CloudFormationTemplate;
    const state = stateOf({
      Fn: fnRecord(ARN_1),
      R: record(undefined, { maskedPropertyFingerprints: { Value: maskedPropertyFingerprint(value) }, dependencies: ['Fn'] }),
    });
    const levels = [['Fn'], ['R']];
    const first = await deploy({ state, template: t(OLD), levels });
    expect(first.thrown).toBeUndefined();
    expect(first.updated).toEqual(['R']);
    const second = await deploy({ state: first.saved!, template: t(OLD), levels });
    expect(second.thrown).toBeUndefined();
    expect(second.updated).toEqual([]);
    const moved = structuredClone(first.saved!);
    moved.resources['Fn'] = fnRecord(ARN_2);
    const third = await deploy({ state: moved, template: t(OLD), levels });
    expect(third.thrown).toBeUndefined();
    expect(third.updated).toEqual(['R']);
    // A CREATE binds its MACs too: the next deploy settles the key.
    const created = await deploy({ state: stateOf({ Fn: fnRecord(ARN_1) }), template: t(OLD), levels });
    expect(created.thrown).toBeUndefined();
    const entry = (created.saved!.resources['R']!.noEchoValueMacs as Record<string, Record<string, unknown>>)['Value']!;
    expect(entry['cdkd:inputs']).toEqual({ fingerprint: expect.stringMatching(/^inputs-sha256:/) });
    const afterCreate = await deploy({ state: created.saved!, template: t(OLD), levels });
    expect(afterCreate.thrown).toBeUndefined();
    expect(afterCreate.updated).toEqual([]);
  });

  it('cdkd diff claims no MAC change where a resolved input holds the NoEcho value (the deploy cannot position it)', async () => {
    const saved = await stamped();
    // The queue ARN now embeds the new NoEcho value: the deploy finds that
    // value outside a parameter position and gives no verdict.
    saved.resources['Fn'] = fnRecord(`${ARN_1}-${NEW}`);
    const preview = await previewNoEchoMacChanges({
      changes: new Map([
        [
          'R',
          {
            logicalId: 'R',
            resourceType: 'AWS::ApiGateway::RestApi',
            changeType: 'NO_CHANGE',
            currentProperties: { Body: '***' },
            desiredProperties: { Body: '***' },
          } as ResourceChange,
        ],
      ]),
      template: apiTemplate(NEW),
      resources: saved.resources,
      parameterValues: { Token: NEW },
      sources: { parameters: new Set(['Token']) },
      nestedChild: false,
      stackName: 's',
      region: 'us-east-1',
      stackInstanceId: undefined,
      logger: { debug: () => undefined, info: () => undefined },
      inputSources: {
        template: apiTemplate(NEW),
        parameterInput: (name: string) =>
          name === 'Token' ? { kind: 'secret' } : { kind: 'unknown' },
        resolve: async (node: unknown) => {
          const text = JSON.stringify(node);
          if (text.includes('AWS::Region')) return { value: 'us-east-1' };
          return { value: `${ARN_1}-${NEW}` };
        },
      },
    });
    expect(preview).toEqual([]);
    // Control: the same preview with an ARN free of the value names the Body.
    const control = await previewNoEchoMacChanges({
      changes: new Map([
        [
          'R',
          {
            logicalId: 'R',
            resourceType: 'AWS::ApiGateway::RestApi',
            changeType: 'NO_CHANGE',
            currentProperties: { Body: '***' },
            desiredProperties: { Body: '***' },
          } as ResourceChange,
        ],
      ]),
      template: apiTemplate(NEW),
      resources: saved.resources,
      parameterValues: { Token: NEW },
      sources: { parameters: new Set(['Token']) },
      nestedChild: false,
      stackName: 's',
      region: 'us-east-1',
      stackInstanceId: undefined,
      logger: { debug: () => undefined, info: () => undefined },
      inputSources: {
        template: apiTemplate(NEW),
        parameterInput: (name: string) =>
          name === 'Token' ? { kind: 'secret' } : { kind: 'unknown' },
        resolve: async (node: unknown) =>
          JSON.stringify(node).includes('AWS::Region') ? { value: 'us-east-1' } : { value: ARN_2 },
      },
    });
    expect(control).toEqual(['R.Body']);
  });

  it('cdkd diff claims nothing when a NoEcho value is unbound or split across joined operands', async () => {
    const saved = await stamped();
    const split = {
      ...BODY,
      'x-split': { 'Fn::Join': ['', [{ 'Fn::GetAtt': ['Fn', 'Arn'] }, { Ref: 'AWS::Region' }]] },
    };
    const run = (
      body: Record<string, unknown>,
      values: Record<string, unknown>,
      region: string,
      arn: string,
      noEcho: string[] = ['Token']
    ) =>
      previewNoEchoMacChanges({
        changes: new Map([
          [
            'R',
            {
              logicalId: 'R',
              resourceType: 'AWS::ApiGateway::RestApi',
              changeType: 'NO_CHANGE',
              currentProperties: { Body: '***' },
              desiredProperties: { Body: '***' },
            } as ResourceChange,
          ],
        ]),
        template: apiTemplate(NEW, body),
        resources: {
          ...saved.resources,
          R: { ...saved.resources['R']!, maskedPropertyFingerprints: { Body: maskedPropertyFingerprint(body) } },
        },
        parameterValues: values,
        sources: { parameters: new Set(noEcho) },
        nestedChild: false,
        stackName: 's',
        region: 'us-east-1',
        stackInstanceId: undefined,
        logger: { debug: () => undefined, info: () => undefined },
        inputSources: {
          template: apiTemplate(NEW, body),
          parameterInput: (name: string) => (name === 'Token' ? { kind: 'secret' } : { kind: 'unknown' }),
          resolve: async (node: unknown) =>
            JSON.stringify(node).includes('AWS::Region') ? { value: region } : { value: arn },
        },
      });
    // The value is joined from the two resolved operands.
    const head = NEW.slice(0, 7);
    expect(await run(split, { Token: NEW }, NEW.slice(7), head)).toEqual([]);
    // Control: the same operands without the value name the Body.
    expect(await run(split, { Token: NEW }, 'us-east-1', ARN_2)).toEqual(['R.Body']);
    // Another NoEcho parameter of the stack with no value here: no needle to
    // search for, so no claim (the Body's own Token MAC still differs).
    expect(await run(BODY, { Token: NEW }, 'us-east-1', ARN_2, ['Token', 'Other'])).toEqual([]);
    expect(await run(BODY, { Token: NEW, Other: 'zz-other' }, 'us-east-1', ARN_2, ['Token', 'Other'])).toEqual([
      'R.Body',
    ]);
    // A list (CommaDelimitedList) NoEcho value: each item is a needle.
    expect(
      await run(BODY, { Token: NEW, Other: ['zz', 'list-item-6209'] }, 'us-east-1', `${ARN_2}-list-item-6209`, [
        'Token',
        'Other',
      ])
    ).toEqual([]);
    // A resolved OBJECT whose key holds the value (with a quote): keys are
    // searched raw too.
    const objectArn = { 'k-q"key-6209': 'v' } as unknown as string;
    expect(await run(BODY, { Token: NEW, Other: 'q"key-6209' }, 'us-east-1', objectArn, ['Token', 'Other'])).toEqual(
      []
    );
    expect(await run(BODY, { Token: NEW, Other: 'zz-other' }, 'us-east-1', objectArn, ['Token', 'Other'])).toEqual([
      'R.Body',
    ]);
    // A value holding a quote, found in the raw leaves (the JSON text escapes it).
    expect(
      await run(BODY, { Token: NEW, Other: 'q"uote' }, 'us-east-1', `${ARN_2}-q"uote`, ['Token', 'Other'])
    ).toEqual([]);
  });

  it('cdkd diff: an input it cannot resolve makes no claim', async () => {
    const saved = await stamped();
    const out = await previewNoEchoMacChanges({
      changes: new Map([
        [
          'R',
          {
            logicalId: 'R',
            resourceType: 'AWS::ApiGateway::RestApi',
            changeType: 'NO_CHANGE',
            currentProperties: { Body: '***' },
            desiredProperties: { Body: '***' },
          } as ResourceChange,
        ],
      ]),
      template: apiTemplate(NEW),
      resources: saved.resources,
      parameterValues: { Token: NEW },
      sources: { parameters: new Set(['Token']) },
      nestedChild: false,
      stackName: 's',
      region: 'us-east-1',
      stackInstanceId: undefined,
      logger: { debug: () => undefined, info: () => undefined },
      inputSources: {
        template: apiTemplate(NEW),
        parameterInput: (name: string) => (name === 'Token' ? { kind: 'secret' } : { kind: 'unknown' }),
        resolve: () => Promise.reject(new Error('unreadable')),
      },
    });
    expect(out).toEqual([]);
  });

  it('cdkd diff over-claims a NoEcho value an intrinsic joins around a delimiter (documented; the deploy warns instead)', async () => {
    const saved = await stamped();
    const delimited = {
      ...BODY,
      'x-split': { 'Fn::Join': ['-', [{ 'Fn::GetAtt': ['Fn', 'Arn'] }, { Ref: 'AWS::Region' }]] },
    };
    const head = NEW.slice(0, NEW.indexOf('-'));
    const tail = NEW.slice(NEW.indexOf('-') + 1);
    const out = await previewNoEchoMacChanges({
      changes: new Map([
        [
          'R',
          {
            logicalId: 'R',
            resourceType: 'AWS::ApiGateway::RestApi',
            changeType: 'NO_CHANGE',
            currentProperties: { Body: '***' },
            desiredProperties: { Body: '***' },
          } as ResourceChange,
        ],
      ]),
      template: apiTemplate(NEW, delimited),
      resources: {
        ...saved.resources,
        R: { ...saved.resources['R']!, maskedPropertyFingerprints: { Body: maskedPropertyFingerprint(delimited) } },
      },
      parameterValues: { Token: NEW },
      sources: { parameters: new Set(['Token']) },
      nestedChild: false,
      stackName: 's',
      region: 'us-east-1',
      stackInstanceId: undefined,
      logger: { debug: () => undefined, info: () => undefined },
      inputSources: {
        template: apiTemplate(NEW, delimited),
        parameterInput: (name: string) => (name === 'Token' ? { kind: 'secret' } : { kind: 'unknown' }),
        resolve: async (node: unknown) =>
          JSON.stringify(node).includes('AWS::Region') ? { value: tail } : { value: head },
      },
    });
    // The Join's result spells the value, which neither its operands nor
    // their run-together text holds: the preview names the Body, the deploy's
    // positioned guard would decline it.
    expect(out).toEqual(['R.Body']);
  });

  it('a Body also holding an unchanged {{resolve:}} reference beside the GetAtt settles, and a rotation does not re-send it', async () => {
    const REF = '{{resolve:secretsmanager:s6146:SecretString:queue::}}';
    const body = { ...BODY, 'x-ref': REF };
    const state = initial(body);
    (state.resources['R']!.properties['Body'] as Record<string, unknown>)['x-ref'] = REF;
    const first = await deploy({ state, template: apiTemplate(OLD, body), levels: LEVELS });
    expect(first.noEchoOnly['R']).toEqual(['Body']);
    expect('cdkd:inputs' in entryOf(first.saved!)).toBe(true);
    const again = await deploy({ state: first.saved!, template: apiTemplate(OLD, body), levels: LEVELS });
    expect(again.thrown).toBeUndefined();
    expect(again.updated).toEqual([]);
    secretVersion.id = 'ffffffff-0000-1111-2222-333333333333';
    const rotated = await deploy({ state: first.saved!, template: apiTemplate(OLD, body), levels: LEVELS });
    expect(rotated.thrown).toBeUndefined();
    expect(rotated.updated).toEqual([]);
  });

  it('cdkd diff agrees: nothing for the settled Body, the property for a moved GetAtt', async () => {
    const { computeStackDiff } = await import('../../../src/cli/commands/diff-recursive.js');
    const saved = await stamped();
    const backend = { getState: async () => null } as never;
    const diffOf = async (state: StackState, tpl: CloudFormationTemplate) =>
      (
        await computeStackDiff(state, tpl, 'us-east-1', 's', backend, new DiffCalculator(), {
          previewMaskedInputs: true,
        })
      ).changes.get('R')!;
    expect((await diffOf(saved, apiTemplate(OLD))).changeType).toBe('NO_CHANGE');
    // A changed NoEcho value: the deploy puts the Body, and the diff says so.
    const changed = await diffOf(saved, apiTemplate(NEW));
    expect(changed.changeType).toBe('UPDATE');
    expect(changed.propertyChanges?.map((pc) => pc.path)).toEqual(['Body']);
    expect(logs.some((l) => l.includes('R.Body read a NoEcho parameter whose value changed'))).toBe(true);
    const moved = structuredClone(saved);
    moved.resources['Fn'] = fnRecord(ARN_2);
    const shown = await diffOf(moved, apiTemplate(OLD));
    expect(shown.changeType).toBe('UPDATE');
    expect(shown.propertyChanges?.map((pc) => pc.path)).toEqual(['Body']);
  });
});
