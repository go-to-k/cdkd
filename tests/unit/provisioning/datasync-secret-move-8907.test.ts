/**
 * go-to-k/cdkd#8907: a DataSync location moves between a secret DataSync manages and a
 * customer-managed one, as CloudFormation lets it. DataSync refuses both kinds together, and Cloud
 * Control refuses to remove the CmkSecretConfig block, so the patch removes its writable member.
 */
import fc from 'fast-check';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';

const send = vi.fn();
const logged = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send, config: { region: vi.fn(async () => 'us-east-1') } },
    // DescribeType unavailable: the bundled schema snapshot answers.
    cloudFormation: {
      send: vi.fn(async () => {
        throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
      }),
    },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: (...args: unknown[]) => logged(...args),
    info: (...args: unknown[]) => logged(...args),
    warn: (...args: unknown[]) => logged(...args),
    error: (...args: unknown[]) => logged(...args),
    child: () => child,
  };
  return { getLogger: () => child };
});

import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  CC_WRITE_ONLY_REMOVALS,
  ccWriteOnlyRemovalText,
  findCcWriteOnlyRemovalRefusals,
} from '../../../src/provisioning/cc-write-only-removals.js';
import { findCcTopLevelRemovalRefusals } from '../../../src/provisioning/cc-top-level-removals.js';
import { classifyCcRemovals } from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import {
  beginCommandInterruptScope,
  endCommandInterruptScope,
  isInterruptedWaitError,
  resetInterruptWatchLatch,
} from '../../../src/provisioning/interrupt-watch.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import type { UpdateContext } from '../../../src/types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../src/types/state.js';

const SECRET = 'cdkd-test-placeholder';
// A new location per test: the module remembers the key a move took off, by location.
let ID = '';
let locations = 0;
const KEY = { KmsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/k' };
const LIVE_CMK = { ...KEY, SecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:m' };
const CUSTOM = {
  SecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:c',
  SecretAccessRoleArn: 'arn:aws:iam::123456789012:role/r',
};

const LOCATIONS = [
  [
    'AWS::DataSync::LocationObjectStorage',
    'SecretKey',
    SECRET,
    { ServerHostname: 'example.com', BucketName: 'b', AccessKey: 'a' },
  ],
  [
    'AWS::DataSync::LocationAzureBlob',
    'AzureBlobSasConfiguration',
    { AzureBlobSasToken: SECRET },
    { AzureBlobAuthenticationType: 'SAS', AzureBlobContainerUrl: 'https://e.example.com/c' },
  ],
  [
    'AWS::DataSync::LocationFSxWindows',
    'Password',
    SECRET,
    {
      FsxFilesystemArn: 'arn:aws:fsx:us-east-1:123456789012:file-system/fs-0123456789abcdef0',
      SecurityGroupArns: ['arn:aws:ec2:us-east-1:123456789012:security-group/sg-0123456789abcdef0'],
      User: 'Admin',
    },
  ],
] as const;

type Bag = Record<string, unknown>;
type PatchOp = { op: string; path: string; value?: unknown };

function wire(live: Bag): void {
  send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
    switch (cmd.constructor.name) {
      case 'UpdateResourceCommand':
        return { ProgressEvent: { RequestToken: 'tok' } };
      case 'GetResourceRequestStatusCommand':
        return { ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: ID } };
      case 'GetResourceCommand':
        return { ResourceDescription: { Identifier: ID, Properties: JSON.stringify(live) } };
      default:
        return {};
    }
  });
}

function patchSent(): PatchOp[] {
  const updates = send.mock.calls
    .map((c) => c[0] as { constructor: { name: string }; input: Record<string, string> })
    .filter((cmd) => cmd.constructor.name === 'UpdateResourceCommand');
  expect(updates).toHaveLength(1);
  return JSON.parse(updates[0]!.input['PatchDocument']!) as PatchOp[];
}

const at = (patch: PatchOp[], key: string): PatchOp[] =>
  patch.filter((op) => op.path === `/${key}` || op.path.startsWith(`/${key}/`));

function planRefusals(
  type: string,
  recorded: Bag,
  desired: Bag,
  edit: (pc: PropertyChange) => PropertyChange = (pc) => pc
): string[] {
  const keys = new Set([...Object.keys(recorded), ...Object.keys(desired)]);
  const change = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: type,
    desiredProperties: desired,
    propertyChanges: [...keys]
      .filter((path) => recorded[path] !== desired[path])
      .map((path) => ({
        path,
        oldValue: recorded[path],
        newValue: desired[path],
        requiresReplacement: false,
      }))
      .map(edit),
  } as ResourceChange;
  const record = {
    physicalId: ID,
    resourceType: type,
    attributes: {},
    dependencies: [],
    provisionedBy: 'cc-api',
    properties: recorded,
  } as ResourceState;
  const input = {
    changes: new Map([['R', change]]),
    stateResources: { R: record },
    routesToCloudControl: () => true,
  };
  return [...findCcWriteOnlyRemovalRefusals(input), ...findCcTopLevelRemovalRefusals(input)].map(
    (r) => r.property
  );
}

beforeEach(() => {
  ID = `arn:aws:datasync:us-east-1:123456789012:location/loc-${String(++locations).padStart(17, '0')}`;
  send.mockReset();
  logged.mockReset();
});

describe.each(LOCATIONS)('%s', (type, secretKey, secret, base) => {
  const cmk: Bag = { ...base, [secretKey]: secret, CmkSecretConfig: KEY };
  const managed: Bag = { ...base, [secretKey]: secret };
  const custom: Bag = { ...base, CustomSecretConfig: CUSTOM };
  const update = (desired: Bag, previous: Bag, context?: UpdateContext) =>
    new CloudControlProvider().update('R', ID, type, desired, previous, context);

  it('plans every move between the three kinds of secret, both ways', () => {
    for (const from of [cmk, managed, custom]) {
      for (const to of [cmk, managed, custom]) expect(planRefusals(type, from, to)).toEqual([]);
    }
  });

  it('still refuses dropping the secret with no customer-managed one declared', () => {
    expect(planRefusals(type, cmk, base)).toEqual([secretKey]);
    expect(planRefusals(type, managed, base)).toEqual([secretKey]);
  });

  it('a revert to the customer-managed secret keeps no forward secret back', () => {
    const sorted = classifyCcRemovals(type, custom, cmk, undefined, [], true);
    expect([...sorted.keep, ...sorted.secret]).toEqual([]);
  });

  it('plans the move beside a secret this deploy replaces, but not one it cannot see declared', () => {
    const pending = (template: unknown) => (pc: PropertyChange) =>
      pc.path === 'CustomSecretConfig'
        ? { ...pc, newValueKnownAfterDeploy: true, newValueTemplate: template }
        : pc;
    expect(
      planRefusals(type, cmk, custom, pending({ ...CUSTOM, SecretArn: { Ref: 'Secret' } }))
    ).toEqual([]);
    expect(planRefusals(type, cmk, custom, pending({ 'Fn::GetAtt': ['Maker', 'Config'] }))).toEqual(
      [secretKey]
    );
  });

  it('a revert puts back the KMS key AWS still held for a template that had dropped it', async () => {
    wire({ ...base, CustomSecretConfig: CUSTOM });
    const observed = { ...managed, CmkSecretConfig: LIVE_CMK };
    await update(managed, custom, { replayingState: true, restoredObservedProperties: observed });
    expect(at(patchSent(), 'CmkSecretConfig')).toEqual([
      { op: 'add', path: '/CmkSecretConfig', value: KEY },
    ]);
  });

  // `--no-capture-observed-state`: only the move itself saw the key.
  it('a revert with no observed values puts back the KMS key the move took off', async () => {
    const at2 = `${ID}-unobserved`;
    const provider = new CloudControlProvider();
    wire({ ...base, CmkSecretConfig: LIVE_CMK });
    await provider.update('R', at2, type, custom, managed);
    // A retry of the move finds the key already gone.
    wire({ ...base });
    await provider.update('R', at2, type, custom, managed);
    send.mockClear();
    wire({ ...base, CustomSecretConfig: CUSTOM });
    await provider.update('R', at2, type, managed, custom, { replayingState: true });
    expect(at(patchSent(), 'CmkSecretConfig')).toEqual([
      { op: 'add', path: '/CmkSecretConfig', value: KEY },
    ]);
    expect(JSON.stringify(logged.mock.calls)).not.toContain('no record of a KMS key');
  });

  it("a rollback of several deploys restores each record's own KMS key", async () => {
    const id = `${ID}-segments`;
    const provider = new CloudControlProvider();
    const newer = { KmsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/newer' };
    // Reverting the newer deploy moves the location back to the customer-managed secret.
    wire({ ...base, CmkSecretConfig: { ...LIVE_CMK, ...newer } });
    await provider.update('R', id, type, custom, managed, { replayingState: true });
    send.mockClear();
    wire({ ...base, CustomSecretConfig: CUSTOM });
    await provider.update('R', id, type, managed, custom, {
      replayingState: true,
      restoredObservedProperties: { ...managed, CmkSecretConfig: LIVE_CMK },
    });
    expect(at(patchSent(), 'CmkSecretConfig')).toEqual([
      { op: 'add', path: '/CmkSecretConfig', value: KEY },
    ]);
  });

  it.each([
    ['nothing saw the location before', 'unseen', undefined, true],
    ['the record holds observed values without a key', 'keyless', { ...managed }, false],
  ])('a revert warns about a lost KMS key only when %s', async (_when, id, observed, warned) => {
    wire({ ...base, CustomSecretConfig: CUSTOM });
    await new CloudControlProvider().update('R', `${ID}-${id}`, type, managed, custom, {
      replayingState: true,
      ...(observed && { restoredObservedProperties: observed }),
    });
    expect(at(patchSent(), 'CmkSecretConfig')).toEqual([]);
    expect(JSON.stringify(logged.mock.calls).includes('no record of a KMS key')).toBe(warned);
  });

  it('a revert re-sends the update DataSync refused while the secret name is held', async () => {
    wire({ ...base, CustomSecretConfig: CUSTOM });
    const answer = send.getMockImplementation()!;
    let polls = 0;
    send.mockImplementation(async (cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'GetResourceRequestStatusCommand' && ++polls === 1
        ? {
            ProgressEvent: {
              OperationStatus: 'FAILED',
              ErrorCode: 'InvalidRequest',
              StatusMessage: 'Invalid request provided: Unable to write secret in Secrets Manager.',
            },
          }
        : answer(cmd)
    );
    const provider = new CloudControlProvider();
    vi.spyOn(provider as unknown as { sleep: () => Promise<void> }, 'sleep').mockResolvedValue();
    await provider.update('R', ID, type, cmk, custom, { replayingState: true });
    const sent = send.mock.calls
      .map((c) => c[0] as { constructor: { name: string }; input: Record<string, string> })
      .filter((cmd) => cmd.constructor.name === 'UpdateResourceCommand')
      .map((cmd) => cmd.input['PatchDocument']);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
    expect(JSON.stringify(logged.mock.calls)).toContain('re-sending');
    expect(JSON.stringify(logged.mock.calls)).not.toContain(SECRET);
  });

  it('a revert that leaves no customer-managed secret adds no KMS key', async () => {
    wire({ ...base, CmkSecretConfig: LIVE_CMK });
    const observed = { ...managed, CmkSecretConfig: LIVE_CMK };
    await update(managed, { ...managed, Tags: [{ Key: 'k', Value: 'v' }] }, {
      replayingState: true,
      restoredObservedProperties: observed,
    });
    expect(at(patchSent(), 'CmkSecretConfig')).toEqual([]);
  });

  it('a deploy to a secret without a KMS key adds none', async () => {
    wire({ ...base, CustomSecretConfig: CUSTOM });
    const observed = { ...managed, CmkSecretConfig: LIVE_CMK };
    await update(managed, custom, { restoredObservedProperties: observed });
    expect(at(patchSent(), 'CmkSecretConfig')).toEqual([]);
  });

  it('removes only the writable member when it moves to a customer-managed secret', async () => {
    wire({ ...base, CmkSecretConfig: LIVE_CMK });
    await update(custom, cmk);
    const patch = patchSent();
    expect(at(patch, 'CmkSecretConfig')).toEqual([
      { op: 'remove', path: '/CmkSecretConfig/KmsKeyArn' },
    ]);
    expect(at(patch, 'CustomSecretConfig')).toEqual([
      { op: 'add', path: '/CustomSecretConfig', value: CUSTOM },
    ]);
    expect(at(patch, secretKey)).toEqual([]);
  });

  it('sends nothing for a KMS key the template drops without moving, as CloudFormation does', async () => {
    wire({ ...base, CmkSecretConfig: LIVE_CMK });
    await update({ ...managed, Tags: [{ Key: 'k', Value: 'v' }] }, cmk);
    const patch = patchSent();
    expect(at(patch, 'Tags')).toHaveLength(1);
    expect(at(patch, 'CmkSecretConfig')).toEqual([]);
  });

  it('sends no remove Cloud Control would refuse when AWS already dropped the block', async () => {
    wire({ ...base });
    await update(custom, cmk);
    expect(at(patchSent(), 'CmkSecretConfig')).toEqual([]);
  });

  it.each([
    ['a deploy', undefined],
    // The revert of a failed deploy: leaving the KMS key out would store the secret without it.
    ['a rollback', { replayingState: true }],
  ])('drops the customer-managed secret and re-sends the declared one: %s', async (_by, context) => {
    wire({ ...base, CustomSecretConfig: CUSTOM });
    await update(cmk, custom, context);
    const patch = patchSent();
    expect(at(patch, 'CustomSecretConfig')).toEqual([{ op: 'remove', path: '/CustomSecretConfig' }]);
    expect(at(patch, 'CmkSecretConfig')).toEqual([
      { op: 'add', path: '/CmkSecretConfig', value: KEY },
    ]);
    expect(at(patch, secretKey)).toEqual([{ op: 'add', path: `/${secretKey}`, value: secret }]);
    expect(JSON.stringify(logged.mock.calls)).not.toContain(SECRET);
  });
});

describe('the name of the secret DataSync just deleted', () => {
  const [type, secretKey, secret, base] = LOCATIONS[0];
  const custom: Bag = { ...base, CustomSecretConfig: CUSTOM };
  const managed: Bag = { ...base, [secretKey]: secret };
  const HELD =
    'Invalid request provided: Unable to write secret in Secrets Manager. Reason: DataSync is unable to write secret in secrets manager.';

  /** Answers the first updates with these status messages, then with success. */
  function wireRefusals(messages: string[], live: Bag): void {
    wire(live);
    const answer = send.getMockImplementation()!;
    const left = [...messages];
    send.mockImplementation(async (cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'GetResourceRequestStatusCommand' && left.length > 0
        ? {
            ProgressEvent: {
              OperationStatus: 'FAILED',
              ErrorCode: 'InvalidRequest',
              StatusMessage: left.shift(),
            },
          }
        : answer(cmd)
    );
  }
  let sentKeys: readonly string[] | undefined;
  function run(
    desired: Bag,
    previous: Bag,
    onSleep: () => void | Promise<unknown> = () => undefined,
    context?: UpdateContext
  ) {
    const provider = new CloudControlProvider();
    const sleep = vi
      .spyOn(provider as unknown as { sleep: (ms: number) => Promise<void> }, 'sleep')
      .mockImplementation(async () => void (await onSleep()));
    const outcome = provider
      .update('R', ID, type, desired, previous, context)
      .then((result) => void (sentKeys = result.sentTopLevelKeys))
      .catch((error: unknown) => error);
    return outcome.then((error) => ({
      error,
      waited: sleep.mock.calls.reduce((sum, [ms]) => sum + ms, 0),
      patches: send.mock.calls
        .map((c) => c[0] as { constructor: { name: string }; input: Record<string, string> })
        .filter((cmd) => cmd.constructor.name === 'UpdateResourceCommand')
        .map((cmd) => cmd.input['PatchDocument']!),
    }));
  }

  it('re-sends the same patch until the name is free', async () => {
    wireRefusals([HELD, HELD, HELD], custom);
    const { error, waited, patches } = await run(managed, custom);
    expect(error).toBeUndefined();
    expect(patches).toHaveLength(4);
    expect(new Set(patches).size).toBe(1);
    expect(waited).toBeGreaterThanOrEqual(30_000);
    expect(JSON.stringify(logged.mock.calls)).not.toContain(SECRET);
  });

  it('gives up after one minute in all, however often the fallbacks re-send', async () => {
    // Members the template leaves out, which the fallbacks drop one send at a time.
    wireRefusals(Array<string>(40).fill(HELD), { ...custom, ServerPort: 443, ServerProtocol: 'HTTPS' });
    const { error, waited, patches } = await run(managed, custom);
    expect(String(error)).toContain('Unable to write secret in Secrets Manager');
    expect(patches.length).toBeGreaterThan(5);
    expect(waited).toBeGreaterThanOrEqual(60_000);
    expect(waited).toBeLessThan(65_000);
  });

  it('waits only for this refusal, and only when it leaves a customer-managed secret', async () => {
    wireRefusals(Array<string>(40).fill(HELD), base);
    const kept = await run({ ...managed, AccessKey: 'other' }, managed);
    expect(String(kept.error)).toContain('Unable to write secret');
    expect(kept.waited).toBeLessThan(5_000);
    wireRefusals(Array<string>(40).fill('Invalid request provided: no.'), custom);
    const other = await run(managed, custom);
    expect(String(other.error)).toContain('Invalid request provided: no.');
    expect(other.waited).toBeLessThan(5_000);
  });

  it('a revert drops a KMS key that AWS can no longer use, with a warning', async () => {
    wireRefusals(Array<string>(5).fill(HELD), custom);
    const { error, patches } = await run(managed, custom, undefined, {
      replayingState: true,
      restoredObservedProperties: { ...managed, CmkSecretConfig: LIVE_CMK },
    });
    expect(error).toBeUndefined();
    const keyed = patches.map((patch) => at(JSON.parse(patch) as PatchOp[], 'CmkSecretConfig').length);
    expect(keyed).toEqual([1, 1, 1, 1, 1, 0]);
    expect(sentKeys).toBeDefined();
    expect(sentKeys).not.toContain('CmkSecretConfig');
    expect(JSON.stringify(logged.mock.calls)).toContain('stored under the AWS managed key');
  });

  // Property twin of specs/tla/datasync-secret-move/CdkdDataSyncSecretMove.tla
  // (RevertCompletes, KeyRestored).
  it('property: a revert completes, and gives up a KMS key only when it is unusable, with a warning', async () => {
    const budget = 4; // the model's Budget (specs/tla/datasync-secret-move/M.cfg)
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: budget }),
        fc.boolean(),
        fc.boolean(),
        async (hold, declared, usable) => {
          fc.pre(!declared || usable);
          vi.clearAllMocks();
          wireRefusals(Array<string>(usable ? hold : budget + 1).fill(HELD), custom);
          const observed = { ...managed, CmkSecretConfig: LIVE_CMK };
          const desired = declared ? { ...managed, CmkSecretConfig: KEY } : managed;
          const { error, patches } = await run(desired, custom, undefined, {
            replayingState: true,
            restoredObservedProperties: observed,
          });
          expect(error).toBeUndefined();
          const last = JSON.parse(patches.at(-1)!) as PatchOp[];
          expect(at(last, 'CmkSecretConfig')).toHaveLength(usable ? 1 : 0);
          expect(JSON.stringify(logged.mock.calls).includes('AWS managed key')).toBe(!usable);
        }
      ),
      { numRuns: 60 }
    );
  });

  it('never drops a KMS key the template declares', async () => {
    wireRefusals(Array<string>(40).fill(HELD), custom);
    const { error, patches } = await run({ ...managed, CmkSecretConfig: KEY }, custom);
    expect(String(error)).toContain('Unable to write secret');
    for (const patch of patches) {
      expect(at(JSON.parse(patch) as PatchOp[], 'CmkSecretConfig')).toHaveLength(1);
    }
  });

  it.each([
    ['no wait that would outlast it', 4_000, 0],
    ['no send after it', 20_000, 21_000],
  ])('keeps to the resource deadline: %s', async (_what, timeoutMs, slept) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    onTestFinished(() => void vi.useRealTimers());
    wireRefusals(Array<string>(40).fill(HELD), custom);
    let outcome: ReturnType<typeof run> | undefined;
    await withResourceDeadline(
      () =>
        (outcome = run(managed, custom, () => {
          if (logged.mock.calls.some(([line]) => String(line).includes('re-sending'))) {
            return vi.advanceTimersByTimeAsync(slept);
          }
          return undefined;
        })),
      { warnAfterMs: 1_000, timeoutMs, onTimeout: () => new Error('deadline fired') } as never
    ).catch(() => undefined);
    const settled = await outcome;
    expect(settled?.error).toBeDefined();
    expect(settled?.patches).toHaveLength(1);
  });

  it('does not give up the KMS key once the resource deadline has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    onTestFinished(() => void vi.useRealTimers());
    wireRefusals(Array<string>(5).fill(HELD), custom);
    const answer = send.getMockImplementation()!;
    let sends = 0;
    send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'UpdateResourceCommand' && ++sends === 5) {
        await vi.advanceTimersByTimeAsync(120_000);
      }
      return answer(cmd);
    });
    let outcome: ReturnType<typeof run> | undefined;
    await withResourceDeadline(
      () =>
        (outcome = run(managed, custom, undefined, {
          replayingState: true,
          restoredObservedProperties: { ...managed, CmkSecretConfig: LIVE_CMK },
        })),
      { warnAfterMs: 1_000, timeoutMs: 100_000, onTimeout: () => new Error('deadline fired') } as never
    ).catch(() => undefined);
    const settled = await outcome;
    expect(settled?.error).toBeDefined();
    expect(settled?.patches).toHaveLength(5);
  });

  it('sends without the KMS key once, however often the fallbacks re-send', async () => {
    wireRefusals(Array<string>(40).fill(HELD), { ...custom, ServerPort: 443, ServerProtocol: 'HTTPS' });
    const { error, patches } = await run(managed, custom, undefined, {
      replayingState: true,
      restoredObservedProperties: { ...managed, CmkSecretConfig: LIVE_CMK },
    });
    expect(String(error)).toContain('Unable to write secret');
    const keyless = patches.filter(
      (patch) => at(JSON.parse(patch) as PatchOp[], 'CmkSecretConfig').length === 0
    );
    expect(keyless).toHaveLength(1);
    expect(JSON.stringify(logged.mock.calls)).not.toContain('AWS managed key');
  });

  it('gives up the KMS key again when the send without it was refused for another reason', async () => {
    wireRefusals([...Array<string>(5).fill(HELD), 'Invalid request provided: no.', HELD], {
      ...custom,
      ServerPort: 443,
      ServerProtocol: 'HTTPS',
    });
    const { error, patches } = await run(managed, custom, undefined, {
      replayingState: true,
      restoredObservedProperties: { ...managed, CmkSecretConfig: LIVE_CMK },
    });
    expect(error).toBeUndefined();
    const keyed = patches.map((patch) => at(JSON.parse(patch) as PatchOp[], 'CmkSecretConfig').length);
    expect(keyed).toEqual([1, 1, 1, 1, 1, 0, 1, 0]);
  });

  it('does not give up the KMS key after Ctrl-C during the last refusal', async () => {
    beginCommandInterruptScope();
    const command = (): void => undefined;
    process.on('SIGINT', command);
    onTestFinished(() => {
      process.off('SIGINT', command);
      endCommandInterruptScope();
      resetInterruptWatchLatch();
    });
    wireRefusals(Array<string>(5).fill(HELD), custom);
    const answer = send.getMockImplementation()!;
    let polls = 0;
    send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'GetResourceRequestStatusCommand' && ++polls === 5) {
        process.emit('SIGINT');
      }
      return answer(cmd);
    });
    const { error, patches } = await run(managed, custom, undefined, {
      replayingState: true,
      restoredObservedProperties: { ...managed, CmkSecretConfig: LIVE_CMK },
    });
    expect(isInterruptedWaitError(error)).toBe(true);
    expect(patches).toHaveLength(5);
  });

  it.each([
    ['the last send with a declared KMS key', { ...managed, CmkSecretConfig: KEY }, 5, undefined],
    [
      'the send without the KMS key',
      managed,
      6,
      { replayingState: true, restoredObservedProperties: { ...managed, CmkSecretConfig: LIVE_CMK } },
    ],
    ['the live read of the fallback', { ...managed, CmkSecretConfig: KEY }, 5, undefined, true],
  ] as const)('lets no fallback re-send after Ctrl-C during %s', async (...row) => {
    const [, desired, pressAt, context, inRead = false] = row as readonly [
      string,
      Bag,
      number,
      UpdateContext | undefined,
      boolean?,
    ];
    beginCommandInterruptScope();
    const command = (): void => undefined;
    process.on('SIGINT', command);
    onTestFinished(() => {
      process.off('SIGINT', command);
      endCommandInterruptScope();
      resetInterruptWatchLatch();
    });
    // ServerPort is undeclared, so a fallback would send again without it.
    wireRefusals(Array<string>(40).fill(HELD), { ...custom, ServerPort: 443 });
    const answer = send.getMockImplementation()!;
    let polls = 0;
    send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      const polled = cmd.constructor.name === 'GetResourceRequestStatusCommand';
      if (polled) polls++;
      const now = inRead ? cmd.constructor.name === 'GetResourceCommand' : polled;
      if (now && polls === pressAt) process.emit('SIGINT');
      return answer(cmd);
    });
    const { error, patches } = await run(desired, custom, undefined, context);
    expect(polls).toBe(pressAt);
    expect(isInterruptedWaitError(error)).toBe(true);
    expect(patches).toHaveLength(pressAt);
  });

  it.each([
    ['with a declared KMS key', { ...managed, CmkSecretConfig: KEY }, 5, undefined],
    [
      'without the KMS key',
      managed,
      6,
      { replayingState: true, restoredObservedProperties: { ...managed, CmkSecretConfig: LIVE_CMK } },
    ],
  ])('reports Ctrl-C during the last send %s, with its refusal', async (_what, desired, last, context) => {
    beginCommandInterruptScope();
    const command = (): void => undefined;
    process.on('SIGINT', command);
    onTestFinished(() => {
      process.off('SIGINT', command);
      endCommandInterruptScope();
      resetInterruptWatchLatch();
    });
    // The live model holds nothing undeclared, so no fallback sends again.
    wireRefusals([...Array<string>(last - 1).fill(HELD), `${HELD} The last one.`], custom);
    const answer = send.getMockImplementation()!;
    let polls = 0;
    send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'GetResourceRequestStatusCommand' && ++polls === last) {
        process.emit('SIGINT');
      }
      return answer(cmd);
    });
    const { error, patches } = await run(desired, custom, undefined, context);
    expect(patches).toHaveLength(last);
    expect(isInterruptedWaitError(error)).toBe(true);
    const chain: string[] = [];
    for (let e = error as Error | undefined; e; e = e.cause as Error | undefined) chain.push(e.message);
    expect(chain.join('\n')).toContain('The last one.');
  });

  it('sends nothing more after Ctrl-C', async () => {
    beginCommandInterruptScope();
    // The command's own handler: the watch force-quits when it is the only listener.
    const command = (): void => undefined;
    process.on('SIGINT', command);
    onTestFinished(() => {
      process.off('SIGINT', command);
      endCommandInterruptScope();
      resetInterruptWatchLatch();
    });
    wireRefusals(Array<string>(40).fill(HELD), { ...custom, ServerPort: 443 });
    let pressed = false;
    const { error, patches } = await run(managed, custom, () => {
      if (pressed || logged.mock.calls.every(([line]) => !String(line).includes('re-sending'))) return;
      pressed = true;
      process.emit('SIGINT');
    });
    expect(pressed).toBe(true);
    expect(isInterruptedWaitError(error)).toBe(true);
    expect(patches).toHaveLength(1);
  });
});

it('names CustomSecretConfig as a way out when only the secret is dropped', () => {
  expect(
    ccWriteOnlyRemovalText('R', 'AWS::DataSync::LocationObjectStorage', 'SecretKey').nextStep
  ).toContain('declare CustomSecretConfig in its place');
  expect(
    ccWriteOnlyRemovalText('R', 'AWS::RDS::DBInstance', 'MasterUserPassword').nextStep
  ).toContain('declare ManageMasterUserPassword: true in its place');
});

it('never reads an object as a managed-password flag', () => {
  const flag = { Nested: { Ref: 'P' } };
  expect(
    planRefusals(
      'AWS::RDS::DBInstance',
      { MasterUserPassword: SECRET },
      { ManageMasterUserPassword: flag },
      (pc) =>
        pc.path === 'ManageMasterUserPassword'
          ? { ...pc, newValueKnownAfterDeploy: true, newValueTemplate: flag }
          : pc
    )
  ).toEqual(['MasterUserPassword']);
});

describe('the locations whose move is not measured', () => {
  it('stay refused, with a message that says the change is unmeasured', () => {
    const secrets = [
      ['AWS::DataSync::LocationHDFS', 'KerberosKeytab'],
      ['AWS::DataSync::LocationSMB', 'Password'],
      ['AWS::DataSync::LocationSMB', 'KerberosKeytab'],
    ] as const;
    for (const [type, secretKey] of secrets) {
      const cmk = { [secretKey]: SECRET, CmkSecretConfig: KEY };
      expect(planRefusals(type, cmk, { CustomSecretConfig: CUSTOM })).toEqual([secretKey]);
      expect(ccWriteOnlyRemovalText('R', type, secretKey).cause).toContain(
        'cdkd has not measured what CloudFormation does with this removal'
      );
    }
  });

  it('are every location holding both kinds of secret that has no measured row', () => {
    const both = [...WRITE_ONLY_PATHS_SNAPSHOT.keys()].filter((type) =>
      /^AWS::DataSync::Location(AzureBlob|FSxWindows|HDFS|ObjectStorage|SMB)$/.test(type)
    );
    expect(both.filter((type) => !CC_WRITE_ONLY_REMOVALS.has(type)).sort()).toEqual([
      'AWS::DataSync::LocationHDFS',
      'AWS::DataSync::LocationSMB',
    ]);
  });
});
