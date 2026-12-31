/**
 * Property twin of `specs/tla/parent-slot/CdkdParentSlot.tla` (go-to-k/cdkd#8076).
 *
 * Over every path the model walks (create-first or delete-first replacement,
 * the deploy succeeding or failing, a failed create-first deploy having sent
 * the old delete or not, the slot read failing or not), random identifiers in
 * either order, and each type in `PARENT_SLOT_TYPES` with its MEASURED Cloud
 * Control traits (a create overwrites the slot; the VPC DHCP association's
 * delete resets the slot whatever it holds, the WAFv2 one answers NotFound on
 * a slot holding another web ACL; both answer a read of an identifier whose
 * slot moved on), the forward deletes run the REAL `CloudControlProvider.delete`
 * and the rollback runs the REAL `cdkd rollback` command (its replay arms, the
 * survivor probe, the real delete). Only the create is a fake, writing the
 * slot as AWS does.
 *
 * The slot ends on the value state records (StateMatchesSlot,
 * CdkdParentSlot.tla:118): the new value after a deploy, the old one after its
 * rollback, and the new one, the op refused and nothing sent, when the slot
 * cannot be read (Converges, CdkdParentSlot.tla:128).
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import fc from 'fast-check';
import type { StackState } from '../../../src/types/state.js';
import { readAtKeyRegion } from '../_state-read-double.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8076);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 60);

/** The fake AWS: the parent's slot, the identifiers Cloud Control answers, the trait. */
const aws = vi.hoisted(() => ({
  slot: undefined as string | undefined,
  answered: new Set<string>(),
  resetsWhatever: true,
  slotReadFails: false,
  valueOf: (_id: string): string => '',
}));

const ccSend = vi.hoisted(() =>
  vi.fn(async (cmd: { constructor: { name: string }; input: { Identifier?: string } }) => {
    const id = cmd.input.Identifier ?? '';
    const notFound = () => Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
    const done = { ProgressEvent: { OperationStatus: 'SUCCESS', RequestToken: 't', Identifier: id } };
    switch (cmd.constructor.name) {
      case 'DeleteResourceCommand': {
        if (!aws.answered.has(id)) throw notFound();
        const value = aws.valueOf(id);
        if (aws.resetsWhatever) aws.slot = 'default';
        else if (aws.slot === value) aws.slot = undefined;
        else throw notFound(); // the WAFv2 handler's own check (measured)
        aws.answered.delete(id);
        return done;
      }
      case 'GetResourceRequestStatusCommand':
        return done;
      case 'GetResourceCommand':
        if (!aws.answered.has(id)) throw notFound();
        return { ResourceDescription: { Identifier: id, Properties: '{"Read":"answered"}' } };
      default:
        return {};
    }
  })
);
const slotSend = vi.hoisted(() =>
  vi.fn(async (cmd: { constructor: { name: string } }) => {
    if (aws.slotReadFails) throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
    return cmd.constructor.name === 'DescribeVpcsCommand'
      ? { Vpcs: [{ VpcId: 'vpc-0p', DhcpOptionsId: aws.slot }] }
      : { WebACL: aws.slot === undefined ? undefined : { ARN: aws.slot } };
  })
);
const holder = vi.hoisted(() => ({ provider: undefined as unknown }));
const logger = vi.hoisted(() => {
  const l: Record<string, unknown> = {};
  Object.assign(l, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  });
  return l;
});

vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => logger }));
vi.mock('../../../src/utils/aws-clients.js', () => {
  const ccClient = { send: ccSend, config: { region: () => Promise.resolve('us-east-1') } };
  return {
    AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
    setAwsClients: vi.fn(),
    runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
    getAwsClients: () =>
      new Proxy({}, { get: (_t, key) => (key === 'then' ? undefined : ccClient) }),
  };
});
vi.mock('@aws-sdk/client-ec2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-ec2')>();
  class EC2Client {
    send = slotSend;
    destroy(): void {}
  }
  return { ...actual, EC2Client };
});
vi.mock('@aws-sdk/client-wafv2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-wafv2')>();
  class WAFV2Client {
    send = slotSend;
    destroy(): void {}
  }
  return { ...actual, WAFV2Client };
});
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider: holder.provider, provisionedBy: 'cc-api' }),
    getProvider: () => holder.provider,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('../../../src/provisioning/nested-stack-context.js', () => ({
  withNestedStackContext: (_ctx: unknown, fn: () => unknown) => fn(),
  getCurrentNestedStackContext: () => undefined,
}));
vi.mock('../../../src/provisioning/resource-name.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/resource-name.js')>()),
  withNameGeneration: (_binding: unknown, fn: () => unknown) => fn(),
  isNameGeneration: (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
  stackInstanceNameSuffix: () => '000000000000',
  withStackScope: (_name: string, fn: () => unknown) => fn(),
  withSkipPrefix: (_skip: boolean, fn: () => unknown) => fn(),
  getCurrentSkipPrefix: () => true,
  explicitNamePropertyFor: () => undefined,
}));
const setupMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: (...args: unknown[]) => setupMock(...args) };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { PARENT_SLOT_TYPES } from '../../../src/provisioning/cloud-control/parent-slot.js';
import { rollbackCommand } from '../../../src/cli/commands/rollback.js';

const REGION = 'us-east-1';
const STACK = 'S';

/** Per type: the parent, a value per number, the record's properties, the delete trait. */
const SHAPES: Record<
  string,
  {
    parent: string;
    value: (n: number) => string;
    props: (parent: string, value: string) => Record<string, string>;
    valueOfProps: (props: Record<string, unknown>) => string;
    resetsWhatever: boolean;
  }
> = {
  'AWS::EC2::VPCDHCPOptionsAssociation': {
    parent: 'vpc-0p',
    value: (n) => `dopt-0${n.toString(16)}`,
    props: (parent, value) => ({ VpcId: parent, DhcpOptionsId: value }),
    valueOfProps: (p) => String(p['DhcpOptionsId']),
    resetsWhatever: true,
  },
  'AWS::WAFv2::WebACLAssociation': {
    parent: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/lb/1',
    value: (n) => `arn:aws:wafv2:us-east-1:123456789012:regional/webacl/acl${n}/${n}`,
    props: (parent, value) => ({ ResourceArn: parent, WebACLArn: value }),
    valueOfProps: (p) => String(p['WebACLArn']),
    resetsWhatever: false,
  },
};

it('SHAPES covers every PARENT_SLOT_TYPES type', () => {
  expect(Object.keys(SHAPES).sort()).toEqual(Object.keys(PARENT_SLOT_TYPES).sort());
});

let saves: StackState[];
beforeEach(() => {
  saves = [];
});

/** Install the failed deploy's state and journal for `cdkd rollback`. */
function installFailedDeploy(input: {
  type: string;
  oldId: string;
  newId: string;
  oldProps: Record<string, string>;
  newProps: Record<string, string>;
  op: Record<string, unknown>;
  supersededOld: boolean;
}): void {
  const rec = (physicalId: string, properties: Record<string, string>) => ({
    physicalId,
    resourceType: input.type,
    properties,
    attributes: {},
    dependencies: [],
    provisionedBy: 'cc-api' as const,
  });
  const state: StackState = {
    version: 9,
    stackName: STACK,
    region: REGION,
    resources: { Assoc: rec(input.newId, input.newProps) } as StackState['resources'],
    outputs: {},
    ...(input.supersededOld && {
      supersededResources: [
        { logicalId: 'Assoc', supersededAt: 1, state: rec(input.oldId, input.oldProps) },
      ],
    }),
    lastModified: 1,
  };
  const backend = {
    getRegistryMarker: vi.fn().mockResolvedValue(null),
    claimRegistryMarker: vi.fn().mockResolvedValue('claimed'),
    lockUnderPrefix: vi.fn().mockResolvedValue(false),
    listTopLevelPrefixes: vi.fn().mockResolvedValue([]),
    recordUnderPrefix: vi.fn().mockResolvedValue('absent'),
    listStacks: vi.fn().mockResolvedValue([{ stackName: STACK, region: REGION }]),
    listRawKeys: vi.fn().mockResolvedValue([]),
    getState: vi.fn().mockResolvedValue(readAtKeyRegion(state, REGION)),
    addRollbackJournalEvidence: vi.fn(async () => undefined),
    loadRollbackJournal: vi.fn().mockResolvedValue({
      journalVersion: 1,
      stackName: STACK,
      region: REGION,
      segments: [
        {
          operations: [
            {
              logicalId: 'Assoc',
              changeType: 'UPDATE',
              resourceType: input.type,
              provisionedBy: 'cc-api',
              physicalId: input.newId,
              previousState: rec(input.oldId, input.oldProps),
              oldResourceRetained: false,
              ...input.op,
            },
          ],
        },
      ],
    }),
    saveState: vi.fn(async (_s: string, _r: string, s: StackState) => {
      saves.push(structuredClone(s));
      return 'etag-2';
    }),
    popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
    setRollbackJournalFailedOperations: vi.fn().mockResolvedValue(undefined),
    deleteState: vi.fn().mockResolvedValue(undefined),
    deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
  };
  setupMock.mockResolvedValue({
    stateBackend: { ...backend, prefix: 'cdkd' },
    lockManager: {
      acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    },
    awsClients: {},
    region: REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: vi.fn(),
  });
}

describe('a deferred parent-slot replacement whose old record cannot be read', () => {
  it('refuses the op rather than re-adopting it, which would leave the slot on the new value', async () => {
    const shape = SHAPES['AWS::EC2::VPCDHCPOptionsAssociation']!;
    const [oldValue, newValue] = [shape.value(1), shape.value(2)];
    const id = (v: string) => `${v}|${shape.parent}`;
    Object.assign(aws, {
      slot: newValue,
      // Cloud Control answers neither identifier: its read fails, so the
      // probe answers 'unknown' (as when its 30 s race expires).
      answered: new Set<string>(),
      resetsWhatever: true,
      slotReadFails: false,
      valueOf: (identifier: string) => identifier.split('|')[0]!,
    });
    const cc = new CloudControlProvider();
    const create = vi.fn();
    holder.provider = {
      create,
      update: vi.fn(),
      delete: cc.delete.bind(cc),
      readCurrentState: vi.fn().mockRejectedValue(new Error('read timed out')),
      parentSlotMoved: cc.parentSlotMoved.bind(cc),
    };
    installFailedDeploy({
      type: 'AWS::EC2::VPCDHCPOptionsAssociation',
      oldId: id(oldValue),
      newId: id(newValue),
      oldProps: shape.props(shape.parent, oldValue),
      newProps: shape.props(shape.parent, newValue),
      op: { oldResourceMaySurvive: 'deferred' },
      supersededOld: true,
    });
    (logger['warn'] as ReturnType<typeof vi.fn>).mockClear();
    await expect(
      rollbackCommand(STACK, {
        force: true,
        yes: true,
        stateBucket: 'b',
        region: REGION,
      } as unknown as Parameters<typeof rollbackCommand>[1])
    ).rejects.toThrow(/failed operation/);
    const warned = (logger['warn'] as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(warned.some((w) => w.includes('Cannot reverse the replacement'))).toBe(true);
    expect(create).not.toHaveBeenCalled();
    expect(aws.slot).toBe(newValue);
    expect(saves.every((st) => st.resources['Assoc']?.physicalId === id(newValue))).toBe(true);
  });
});

describe('a parent-slot replacement ends on the value state records (CdkdParentSlot.tla)', () => {
  it('every model path, every type, the rollback through the real command', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...Object.keys(SHAPES)),
        fc.constantFrom('cf', 'df'),
        fc.boolean(), // the deploy succeeds
        fc.boolean(), // a failed create-first deploy sent the old delete
        fc.boolean(), // the rollback cannot read the slot
        fc.boolean(), // the identifier names the parent first
        fc.integer({ min: 1, max: 0xffff }),
        fc.integer({ min: 1, max: 0xffff }),
        async (type, order, ok, sentBeforeFail, unread, parentFirst, a, b) => {
          fc.pre(a !== b);
          const shape = SHAPES[type]!;
          const oldValue = shape.value(a);
          const newValue = shape.value(b);
          const id = (v: string) => (parentFirst ? `${shape.parent}|${v}` : `${v}|${shape.parent}`);
          const ids = new Map([
            [id(oldValue), oldValue],
            [id(newValue), newValue],
          ]);
          Object.assign(aws, {
            slot: oldValue,
            answered: new Set([id(oldValue)]),
            resetsWhatever: shape.resetsWhatever,
            slotReadFails: false,
            valueOf: (identifier: string) => ids.get(identifier)!,
          });
          const cc = new CloudControlProvider();
          const create = (v: string): void => {
            aws.slot = v; // a create overwrites the slot (measured)
            aws.answered.add(id(v));
          };
          holder.provider = {
            create: vi.fn(async (_l: string, _t: string, props: Record<string, unknown>) => {
              const v = shape.valueOfProps(props);
              create(v);
              return { physicalId: id(v), attributes: {} };
            }),
            update: vi.fn(),
            delete: cc.delete.bind(cc),
            readCurrentState: cc.readCurrentState.bind(cc),
            parentSlotMoved: cc.parentSlotMoved.bind(cc),
          };
          const del = (v: string) => cc.delete('Assoc', id(v), type, {});

          // The forward deploy, its deletes through the real provider.
          let sent = false;
          if (order === 'cf') {
            create(newValue);
            if (ok) await del(oldValue);
            else if (sentBeforeFail) {
              await del(oldValue);
              sent = true;
            }
          } else {
            await del(oldValue);
            sent = true;
            create(newValue);
          }
          if (ok) {
            expect(aws.slot).toBe(newValue);
            return;
          }

          // The rollback, through the real command.
          aws.slotReadFails = unread;
          installFailedDeploy({
            type,
            oldId: id(oldValue),
            newId: id(newValue),
            oldProps: shape.props(shape.parent, oldValue),
            newProps: shape.props(shape.parent, newValue),
            op:
              order === 'df'
                ? { oldDeletedBeforeCreate: true }
                : sent
                  ? {}
                  : { oldResourceMaySurvive: 'deferred' },
            supersededOld: order === 'cf' && !sent,
          });
          saves = [];
          (logger['warn'] as ReturnType<typeof vi.fn>).mockClear();
          const run = rollbackCommand(STACK, {
            force: true,
            yes: true,
            stateBucket: 'b',
            region: REGION,
          } as unknown as Parameters<typeof rollbackCommand>[1]);
          // The deferred arm's probe reads the slot; every delete reads it too.
          const refused = unread && order === 'cf' && !sent;
          if (unread && !refused) {
            // A delete whose slot read fails refuses before sending anything:
            // the op fails with its journal kept, and the slot is never reset.
            await expect(run).rejects.toThrow(/^Rollback completed with 1 (failed|skipped)/);
            const warned = (logger['warn'] as ReturnType<typeof vi.fn>).mock.calls.map((c) =>
              String(c[0])
            );
            expect(warned.some((w) => w.includes('could not read which'))).toBe(true);
            expect([oldValue, newValue]).toContain(aws.slot);
            return;
          }
          if (refused) {
            await expect(run).rejects.toThrow(/failed operation/);
            // The op's own refusal: nothing sent, the journal kept.
            const warned = (logger['warn'] as ReturnType<typeof vi.fn>).mock.calls.map((c) =>
              String(c[0])
            );
            // The replay's refusal, before any delete (not the delete's own).
            expect(
              warned.some(
                (w) => w.includes('Cannot reverse the replacement') && w.includes('could not read which')
              )
            ).toBe(true);
            expect(aws.slot).toBe(newValue);
            expect(saves.every((st) => st.resources['Assoc']?.physicalId === id(newValue))).toBe(
              true
            );
            return;
          }
          await run;
          expect(saves.at(-1)!.resources['Assoc']!.physicalId).toBe(id(oldValue));
          expect(aws.slot).toBe(oldValue);
        }
      ),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  }, 120_000);
});
