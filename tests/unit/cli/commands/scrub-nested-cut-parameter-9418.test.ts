/**
 * go-to-k/cdkd#9418, the `cdkd scrub` route: a piece cut from a `NoEcho` parameter by `Fn::Split`
 * and handed to a nested stack, then on to a grandchild, prints in no scrub line. Differential:
 * two `NoEcho` values of the same length and delimiter positions must log identical lines.
 * Harness from `scrub-nested-string-outthrow-3361.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const { secretValues, FakeSecretsManagerClient, FakeStsClient } = vi.hoisted(() => {
  const secretValues = new Map<string, string>();
  class FakeSecretsManagerClient {
    readonly config = { region: (): Promise<string> => Promise.resolve('us-east-1') };
    send(command: { input?: { SecretId?: string } }): Promise<unknown> {
      const value = secretValues.get(command.input?.SecretId ?? '');
      if (value === undefined) {
        return Promise.reject(
          Object.assign(new Error("Secrets Manager can't find the specified secret."), {
            name: 'ResourceNotFoundException',
          })
        );
      }
      return Promise.resolve({ SecretString: value });
    }
    destroy(): void {}
  }
  class FakeStsClient {
    readonly config = { region: (): Promise<string> => Promise.resolve('us-east-1') };
    send(): Promise<unknown> {
      return Promise.resolve({ Account: '111122223333', Arn: 'arn:aws:iam::111122223333:root' });
    }
    destroy(): void {}
  }
  return { secretValues, FakeSecretsManagerClient, FakeStsClient };
});

vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  SecretsManagerClient: FakeSecretsManagerClient,
}));
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  STSClient: FakeStsClient,
}));

const logLines: string[] = [];
vi.mock('../../../../src/utils/logger.js', () => {
  const push =
    (level: string) =>
    (...args: unknown[]): void =>
      void logLines.push(`${level} ${args.map(String).join(' ')}`);
  const fake = {
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    setLevel: (): void => {},
    child: (): unknown => fake,
  };
  return { getLogger: () => fake };
});

const synthStacks = vi.hoisted(() => [] as unknown[]);
vi.mock('../../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(() => ({
    synthesize: vi.fn().mockImplementation(() => Promise.resolve({ stacks: synthStacks })),
    expandMacrosForStacks: vi.fn().mockResolvedValue(undefined),
  })),
  synthesisStatusMessage: () => 'synthesizing',
}));
vi.mock('../../../../src/cli/config-loader.js', () => ({
  resolveApp: () => 'node app.js',
  resolveStateBucketWithDefault: () => Promise.resolve('cdkd-state-bucket'),
}));
vi.mock('../../../../src/utils/role-arn.js', () => ({ applyRoleArnIfSet: vi.fn() }));

/** The state bucket: `<stack>|<region>` -> the stored record. */
const stateStore = vi.hoisted(() => new Map<string, unknown>());
const stateBackend = vi.hoisted(() => ({
  prefix: 'cdkd',
  getState: vi.fn(),
  saveState: vi.fn(),
  purgeNoncurrentVersions: vi.fn(),
  getRawObject: vi.fn(),
  listStacks: vi.fn(),
}));
vi.mock('../../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => stateBackend),
}));
const releaseLock = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
    listRetiringExports: vi.fn(async () => undefined),
    releaseLock,
  })),
}));
vi.mock('../../../../src/state/export-index-store.js', () => ({
  ExportIndexStore: vi.fn(() => ({
    readPersistedEntries: vi.fn().mockResolvedValue(undefined),
    patchEntry: vi.fn().mockResolvedValue(true),
  })),
}));

import { resetAwsClients } from '../../../../src/utils/aws-clients.js';
import { resetAccountInfoCache } from '../../../../src/deployment/intrinsic-function-resolver.js';
import { clearRecordedSecretExpressions } from '../../../../src/deployment/secret-redaction.js';
import { scrubCommand } from '../../../../src/cli/commands/scrub.js';
import type { StackState } from '../../../../src/types/state.js';

const REGION = 'us-east-1';
const PARENT = 'ParentStack';
const CHILD = `${PARENT}~Child`;
const GRAND = `${CHILD}~Grand`;
const VALUES: Record<string, readonly [string, string]> = {
  mixed: ['Q7-Z9', 'K3-X5'],
  digits: ['17-39', '24-58'],
};
/** A whole `Parameters` block chosen by `Fn::If`, which names no parameter of its own. */
const IF_BLOCK = Symbol('if-block');
const blockOf = (handOn: unknown): unknown =>
  handOn === IF_BLOCK
    ? { 'Fn::If': ['Yes', { G: { Ref: 'P' } }, { G: 'x' }] }
    : { G: handOn };
const HAND_ONS: Record<string, unknown> = {
  IfBlock: IF_BLOCK,
  Ref: { Ref: 'P' },
  Sub: { 'Fn::Sub': '${P}' },
  Join: { 'Fn::Join': ['', [{ Ref: 'P' }, 'g']] },
};

let assemblyDir: string;

function record(stackName: string, resources: StackState['resources']): StackState {
  return { version: 10, region: REGION, stackName, resources, outputs: {}, lastModified: 0 } as StackState;
}

const row = (stack: string, id: string, parameters: Record<string, unknown>) => ({
  physicalId: `arn:cdkd-local:${REGION}:111122223333:nested-stack/${stack}/${id}`,
  resourceType: 'AWS::CloudFormation::Stack',
  properties: { TemplateURL: 'https://example.invalid/t.json', Parameters: parameters },
  attributes: {},
});
const topic = (name: string) => ({
  physicalId: name,
  resourceType: 'AWS::SNS::Topic',
  properties: { TopicName: name },
  attributes: {},
});
const reading = (name: string) => ({
  Type: 'AWS::SNS::Topic',
  Properties: { TopicName: { 'Fn::Join': ['-', ['t', { Ref: name }]] } },
});

function seedApp(value: string, delimiter: string, index: number, handOn: unknown): void {
  const grandPath = path.join(assemblyDir, 'Grand.nested.template.json');
  fs.writeFileSync(
    grandPath,
    JSON.stringify({
      Parameters: { G: { Type: 'String' } },
      Conditions: { GIs: { 'Fn::Equals': [{ Ref: 'G' }, 'zz'] } },
      Resources: { GTopic: reading('G') },
    })
  );
  const childPath = path.join(assemblyDir, 'Child.nested.template.json');
  fs.writeFileSync(
    childPath,
    JSON.stringify({
      Parameters: { P: { Type: 'String' } },
      Conditions: {
        PIs: { 'Fn::Equals': [{ Ref: 'P' }, 'zz'] },
        Yes: { 'Fn::Equals': ['a', 'a'] },
      },
      Resources: {
        PTopic: reading('P'),
        Grand: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'https://example.invalid/t.json', Parameters: blockOf(handOn) },
          Metadata: { 'aws:asset:path': path.basename(grandPath) },
        },
      },
    })
  );
  synthStacks.push({
    stackName: PARENT,
    displayName: PARENT,
    artifactId: PARENT,
    dependencyNames: [], dependencyIds: [],
    region: REGION,
    template: {
      Parameters: { S: { Type: 'String', NoEcho: true, Default: value } },
      Resources: {
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: {
            TemplateURL: 'https://example.invalid/t.json',
            Parameters: { P: { 'Fn::Select': [index, { 'Fn::Split': [delimiter, { Ref: 'S' }] }] } },
          },
          Metadata: { 'aws:asset:path': path.basename(childPath) },
        },
      },
    },
    nestedTemplates: { Child: childPath },
  });
  stateStore.set(`${PARENT}|${REGION}`, record(PARENT, { Child: row(PARENT, 'Child', { P: 'old' }) }));
  stateStore.set(
    `${CHILD}|${REGION}`,
    record(CHILD, { PTopic: topic('t-old'), Grand: row(CHILD, 'Grand', { G: 'old' }) })
  );
  stateStore.set(`${GRAND}|${REGION}`, record(GRAND, { GTopic: topic('t-old') }));
}

async function run(value: string, delimiter: string, index: number, handOn: unknown) {
  stateStore.clear();
  synthStacks.length = 0;
  logLines.length = 0;
  resetAccountInfoCache();
  clearRecordedSecretExpressions();
  seedApp(value, delimiter, index, handOn);
  let error: unknown;
  try {
    await scrubCommand([PARENT], {
      output: 'cdk.out',
      statePrefix: 'cdkd',
      verbose: true,
      dryRun: true,
    } as never);
  } catch (err) {
    error = err;
  }
  return { lines: [...logLines], error: error instanceof Error ? error.message : String(error) };
}

beforeEach(() => {
  assemblyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdkd-scrub-cut-9418-'));
  secretValues.clear();
  process.env['AWS_REGION'] = REGION;
  resetAwsClients();
  stateBackend.getState.mockReset().mockImplementation((stack: string, region: string) => {
    const state = stateStore.get(`${stack}|${region}`);
    return Promise.resolve(
      state === undefined ? null : { state: structuredClone(state), etag: `etag-${stack}` }
    );
  });
  stateBackend.saveState.mockReset().mockResolvedValue('etag-next');
  stateBackend.listStacks.mockReset().mockResolvedValue([]);
  stateBackend.purgeNoncurrentVersions.mockReset().mockResolvedValue(undefined);
  stateBackend.getRawObject.mockReset().mockResolvedValue(null);
  releaseLock.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  fs.rmSync(assemblyDir, { recursive: true, force: true });
  resetAwsClients();
  clearRecordedSecretExpressions();
  delete process.env['AWS_REGION'];
});

describe('cdkd scrub prints no piece cut from a NoEcho parameter in a nested stack (#9418)', () => {
  for (const [pairName, values] of Object.entries(VALUES)) {
    for (const delimiter of ['', '-']) {
      const positions = values[0].split(delimiter).length;
      for (const [handOnName, handOn] of Object.entries(HAND_ONS)) {
        for (let index = 0; index < positions; index++) {
          if (values[0].split(delimiter)[index] === values[1].split(delimiter)[index]) continue;
          it(`${pairName}: piece ${index} of a split by ${JSON.stringify(delimiter)}, handed on by ${handOnName}`, async () => {
            const runs = [];
            for (const value of values) runs.push(await run(value, delimiter, index, handOn));
            expect(
              runs[0]!.lines.some((line) => line.includes('Resolved Ref to parameter: G')),
              runs[0]!.lines.join('\n')
            ).toBe(true);
            expect(runs[0]!.lines.some((line) => line.includes('Evaluated condition GIs'))).toBe(
              true
            );
            expect(runs[1]!.lines).toEqual(runs[0]!.lines);
            expect(runs[1]!.error).toEqual(runs[0]!.error);
          });
        }
      }
    }
  }
});
