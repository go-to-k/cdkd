/**
 * Property twin of `specs/tla/parent-slot/CdkdParentSlot.tla` (go-to-k/cdkd#8076)
 * on the real Cloud Control delete and the real rollback survivor probe: over
 * every path the model walks (create-first or delete-first replacement, the
 * deploy succeeding or failing, the old delete sent or not before the
 * failure), random identifiers in either order, and each type in
 * `PARENT_SLOT_TYPES` with its MEASURED Cloud Control trait (the VPC DHCP
 * association's delete resets the slot whatever it holds; the WAFv2
 * association's delete leaves a slot holding another web ACL; both answer a
 * read of a record whose slot moved on), the slot ends on the value state
 * records (StateMatchesSlot, CdkdParentSlot.tla:112), which is the new value
 * after a deploy and the old one after its rollback (Converges,
 * CdkdParentSlot.tla:114).
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import fc from 'fast-check';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8076);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 200);

/** The fake parent slot, and what Cloud Control's delete does to it. */
const aws = {
  slot: undefined as string | undefined,
  resetsWhatever: true,
  parentOf: (_id: string): { value: string } => ({ value: '' }),
};

const ccSend = vi.fn(async (cmd: { constructor: { name: string }; input: { Identifier?: string } }) => {
  if (cmd.constructor.name === 'DeleteResourceCommand') {
    const { value } = aws.parentOf(cmd.input.Identifier!);
    if (aws.resetsWhatever || aws.slot === value) {
      aws.slot = aws.resetsWhatever ? 'default' : undefined;
    } else {
      throw Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
    }
    // The effect is applied; stop before the status poll.
    throw Object.assign(new Error('stop'), { name: 'StopForTest' });
  }
  // GetResource: Cloud Control answers a read of any identifier (measured).
  return { ResourceDescription: { Properties: '{"Read":"answered"}' } };
});
const ccClient = { send: ccSend, config: { region: () => Promise.resolve('us-east-1') } };
const slotSend = vi.fn(async (cmd: { constructor: { name: string } }) =>
  cmd.constructor.name === 'DescribeVpcsCommand'
    ? { Vpcs: [{ VpcId: 'vpc-0p', DhcpOptionsId: aws.slot }] }
    : { WebACL: aws.slot === undefined ? undefined : { ARN: aws.slot } }
);

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () =>
    new Proxy({}, { get: (_t, key) => (key === 'then' ? undefined : ccClient) }),
}));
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
vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return { getLogger: () => ({ ...l, child: () => l }) };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { probeReplacedSurvivor } from '../../../src/deployment/rollback-executor/replaced-survivor.js';
import { PARENT_SLOT_TYPES } from '../../../src/provisioning/cloud-control/parent-slot.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor/types.js';

/** Per type: how an identifier is built, and the measured delete trait. */
const SHAPES: Record<
  string,
  { parent: string; value: (n: number) => string; resetsWhatever: boolean }
> = {
  'AWS::EC2::VPCDHCPOptionsAssociation': {
    parent: 'vpc-0p',
    value: (n) => `dopt-0${n.toString(16)}`,
    resetsWhatever: true,
  },
  'AWS::WAFv2::WebACLAssociation': {
    parent: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/lb/1',
    value: (n) => `arn:aws:wafv2:us-east-1:123456789012:regional/webacl/acl${n}/${n}`,
    resetsWhatever: false,
  },
};

beforeEach(() => {
  ccSend.mockClear();
  slotSend.mockClear();
});

it('SHAPES covers every PARENT_SLOT_TYPES type', () => {
  expect(Object.keys(SHAPES).sort()).toEqual(Object.keys(PARENT_SLOT_TYPES).sort());
});

describe('a parent-slot replacement ends on the value state records (CdkdParentSlot.tla)', () => {
  it('every model path, every type', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...Object.keys(SHAPES)),
        fc.constantFrom('cf', 'df'),
        fc.boolean(), // the deploy succeeds
        fc.boolean(), // a failed create-first deploy sent the old delete
        fc.boolean(), // the identifier names the parent first
        fc.integer({ min: 1, max: 0xffff }),
        fc.integer({ min: 1, max: 0xffff }),
        async (type, order, ok, sentBeforeFail, parentFirst, a, b) => {
          fc.pre(a !== b);
          const shape = SHAPES[type]!;
          const oldValue = shape.value(a);
          const newValue = shape.value(b);
          const id = (v: string) => (parentFirst ? `${shape.parent}|${v}` : `${v}|${shape.parent}`);
          aws.slot = oldValue;
          aws.resetsWhatever = shape.resetsWhatever;
          aws.parentOf = (identifier) => ({
            value: identifier.split('|').find((p) => p !== shape.parent)!,
          });
          const provider = new CloudControlProvider();
          const del = (v: string) => provider.delete('Assoc', id(v), type, {}).catch(() => undefined);
          const create = (v: string) => {
            aws.slot = v; // a create overwrites the slot (measured)
          };
          let rec: 'old' | 'new';
          let sent = false;
          if (order === 'cf') {
            create(newValue);
            rec = 'new';
            if (ok) await del(oldValue);
            else if (sentBeforeFail) {
              await del(oldValue);
              sent = true;
            }
          } else {
            await del(oldValue);
            sent = true;
            create(newValue);
            rec = 'new';
          }
          if (!ok) {
            // The rollback (replay-reverse-replacement.ts).
            if (order === 'df') {
              await del(newValue);
              create(oldValue);
            } else {
              const verdict = sent
                ? 'gone'
                : await probeReplacedSurvivor(probeScope(provider, type, id(oldValue)), type);
              if (verdict === 'gone') create(oldValue);
              await del(newValue);
            }
            rec = 'old';
          }
          expect(rec).toBe(ok ? 'new' : 'old');
          expect(aws.slot).toBe(rec === 'new' ? newValue : oldValue);
        }
      ),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });
});

function probeScope(
  provider: CloudControlProvider,
  type: string,
  oldId: string
): Parameters<typeof probeReplacedSurvivor>[0] {
  return {
    op: {
      logicalId: 'Assoc',
      resourceType: type,
      previousState: {
        resourceType: type,
        physicalId: oldId,
        properties: {},
        attributes: {},
        dependencies: [],
        provisionedBy: 'cc-api',
      },
    } as unknown as CompletedOperation,
    ctx: {
      region: 'us-east-1',
      logger: {} as never,
      providerRegistry: {
        getProviderFor: () => ({ provider }),
        getProvider: () => provider,
      } as never,
    },
    secrets: new Map(),
    isInterrupted: undefined,
  };
}
