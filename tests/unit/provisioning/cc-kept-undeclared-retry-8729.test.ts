import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8729: a Cloud Control update refused WITHOUT naming a member
// (a Verified Access endpoint's policy removal: "An internal error has
// occurred", HTTP 500, GeneralServiceException) is re-sent once without the
// undeclared top-level members AWS holds whose removal `CC_TOP_LEVEL_REMOVALS`
// measures as kept-cfn-parity (its undeclared SseSpecification). Measured on
// us-east-1: the same patch plus `remove /SseSpecification` completes, the
// policy ends disabled and null, and AWS keeps the key, as CloudFormation.

const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockCloudFormationSend = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudFormation: { send: mockCloudFormationSend },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => child),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

// The REAL ledger, with the row lane 03 of #8040 batch 11 measured injected
// (until that batch's ledger lands): the lookup below is the production one.
const INJECTED_TYPE = vi.hoisted(() => 'AWS::EC2::VerifiedAccessEndpoint');
vi.mock('../../../src/provisioning/cc-top-level-removals.js', async (importOriginal) => {
  const real =
    await importOriginal<typeof import('../../../src/provisioning/cc-top-level-removals.js')>();
  const table = new Map(real.CC_TOP_LEVEL_REMOVALS);
  table.set(INJECTED_TYPE, {
    ...(real.CC_TOP_LEVEL_REMOVALS.get(INJECTED_TYPE) ?? {}),
    SseSpecification: { verdict: 'kept-cfn-parity', measuredOn: '2026-12-20', evidence: '#8729' },
  });
  return { ...real, CC_TOP_LEVEL_REMOVALS: table };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  clearRemovableMembersCache,
  sendWithEmptyKeyRetry,
} from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import { keptUndeclaredRemovals } from '../../../src/provisioning/cc-kept-undeclared-retry.js';
import { CC_TOP_LEVEL_REMOVALS } from '../../../src/provisioning/cc-top-level-removals.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';

type Bag = Record<string, unknown>;

const SSE = { CustomerManagedKeyEnabled: true, KmsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/k' };
const INTERNAL_ERROR =
  'An internal error has occurred (Service: Ec2, Status Code: 500, Request ID: 75b84a8d-7364-4652-81cf-8729063b619a) (SDK Attempt Count: 3)';

/** The update's FAILED event, as cloud-control/wait.ts throws it. */
const failed = (text: string, ccErrorCode = 'GeneralServiceException'): Error =>
  Object.assign(new Error(`UPDATE failed for Ep: ${text}`), {
    name: 'CloudControlOperationFailedError',
    ccOperation: 'UPDATE',
    ccErrorCode,
  });

// The measured endpoint (us-east-1), its CDK template, and the removal patch.
const LIVE: Bag = {
  VerifiedAccessGroupId: 'vagr-1',
  EndpointType: 'cidr',
  AttachmentType: 'vpc',
  SecurityGroupIds: ['sg-1'],
  CidrOptions: { Cidr: '172.31.0.0/24', Protocol: 'tcp', SubnetIds: ['subnet-1'] },
  PolicyEnabled: true,
  PolicyDocument: 'permit(principal,action,resource);',
  SseSpecification: SSE,
};
const DESIRED: Bag = {
  VerifiedAccessGroupId: 'vagr-1',
  EndpointType: 'cidr',
  AttachmentType: 'vpc',
  SecurityGroupIds: ['sg-1'],
  CidrOptions: { Cidr: '172.31.0.0/24', Protocol: 'tcp', SubnetIds: ['subnet-1'] },
};
const PATCH: JsonPatchOp[] = [
  { op: 'remove', path: '/PolicyDocument' },
  { op: 'remove', path: '/PolicyEnabled' },
];
const REMOVE_SSE: JsonPatchOp = { op: 'remove', path: '/SseSpecification' };

async function drive(
  overrides: Partial<Parameters<typeof sendWithEmptyKeyRetry>[0]> & { live?: Bag } = {},
  errors: readonly Error[] = [failed(INTERNAL_ERROR)]
): Promise<{ sent: JsonPatchOp[][]; outcome: 'ok' | Error; logged: string[][] }> {
  const sent: JsonPatchOp[][] = [];
  const logged: string[][] = [];
  let outcome: 'ok' | Error = 'ok';
  const { live = LIVE, ...rest } = overrides;
  try {
    await sendWithEmptyKeyRetry({
      patch: PATCH,
      desired: DESIRED,
      resourceType: INJECTED_TYPE,
      removable: () => Promise.resolve(undefined),
      namedRemovable: () => Promise.resolve(() => true),
      retryNamedUndeclaredMembers: true,
      readLiveModel: () => Promise.resolve(structuredClone(live)),
      send: (ops) => {
        sent.push([...ops]);
        const e = errors[sent.length - 1];
        return e === undefined ? Promise.resolve('done') : Promise.reject(e);
      },
      onRetry: () => undefined,
      onKeptUndeclaredRemoved: (paths) => logged.push([...paths]),
      ...rest,
    });
  } catch (error) {
    outcome = error as Error;
  }
  return { sent, outcome, logged };
}

describe('an unnamed refusal re-sends without measured-kept undeclared members (go-to-k/cdkd#8729)', () => {
  it('the measured endpoint: re-sent once with SseSpecification removed', async () => {
    const { sent, outcome, logged } = await drive();
    expect(outcome).toBe('ok');
    expect(sent).toEqual([PATCH, [...PATCH, REMOVE_SSE]]);
    expect(logged).toEqual([['/SseSpecification']]);
  });

  it('through the production ledger: a real kept-cfn-parity row (VerifiedAccessInstance Description)', async () => {
    const type = 'AWS::EC2::VerifiedAccessInstance';
    expect(CC_TOP_LEVEL_REMOVALS.get(type)?.['Description']?.verdict).toBe('kept-cfn-parity');
    const live = { Description: 'd1', FipsEnabled: false, Tags: [{ Key: 'k', Value: 'v' }] };
    const { sent, outcome } = await drive({
      resourceType: type,
      desired: {},
      live,
      patch: [{ op: 'remove', path: '/Tags' }],
    });
    expect(outcome).toBe('ok');
    expect(sent[1]).toEqual([
      { op: 'remove', path: '/Tags' },
      { op: 'remove', path: '/Description' },
      { op: 'remove', path: '/FipsEnabled' }, // kept-cfn-parity too; `false` is a value AWS holds
    ]);
  });

  it('the re-send reads the live model afresh: a member AWS no longer holds is not removed', async () => {
    const reads: Bag[] = [LIVE, { ...LIVE, SseSpecification: undefined }];
    let n = 0;
    const { sent, outcome } = await drive({
      readLiveModel: () => Promise.resolve(structuredClone(reads[Math.min(n++, 1)]!)),
    });
    expect(outcome).toBeInstanceOf(Error);
    expect(sent).toHaveLength(1);
  });

  it('declines: drift --revert, no opt-in, a non-content code, a timeout, a named refusal', async () => {
    for (const [label, overrides, error] of [
      ['drift --revert', { desiredIsReadBack: true }, failed(INTERNAL_ERROR)],
      ['protection flip (no opt-in)', { retryNamedUndeclaredMembers: undefined }, failed(INTERNAL_ERROR)],
      ['AccessDenied', {}, failed(INTERNAL_ERROR, 'AccessDenied')],
      ['ServiceInternalError', {}, failed(INTERNAL_ERROR, 'ServiceInternalError')],
      ['a timeout', {}, Object.assign(new Error('timed out'), { name: 'TimeoutError' })],
    ] as const) {
      const { sent, outcome } = await drive(overrides as never, [error]);
      expect(outcome, label).toBe(error);
      expect(sent, label).toHaveLength(1);
    }
  });

  it('declines a member the template declares, or one an op writes', async () => {
    const declared = await drive({ desired: { ...DESIRED, SseSpecification: SSE } });
    expect(declared.sent).toHaveLength(1);
    const written = await drive({ patch: [...PATCH, REMOVE_SSE] });
    expect(written.sent).toHaveLength(1);
  });

  it("the re-send's own refusal propagates with the first one appended", async () => {
    const second = failed('still refused');
    const { sent, outcome } = await drive({}, [failed(INTERNAL_ERROR), second]);
    expect(sent).toHaveLength(2);
    expect(outcome).toBe(second);
    expect(second.message).toContain('go-to-k/cdkd#8729');
    expect(second.message).toContain('An internal error has occurred');
  });

  it('beside the #8708 fallback: a refused kept re-send still gets the pre-#8078 request', async () => {
    // An undeclared empty list the #8078 pass removes up front.
    const live = { ...LIVE, SecurityGroupIds: [] };
    const desired = { ...DESIRED, SecurityGroupIds: undefined };
    const upFront: JsonPatchOp = { op: 'remove', path: '/SecurityGroupIds' };
    const { sent, outcome } = await drive(
      { live, desired, removable: () => Promise.resolve(() => true) },
      [failed(INTERNAL_ERROR), failed('still refused')]
    );
    expect(outcome).toBe('ok');
    expect(sent).toEqual([
      [...PATCH, upFront],
      [...PATCH, upFront, REMOVE_SSE],
      PATCH, // #8708: without the up-front removal
    ]);
  });

  it('the #8708 refusal after a refused kept re-send carries the kept one too', async () => {
    const live = { ...LIVE, SecurityGroupIds: [] };
    const desired = { ...DESIRED, SecurityGroupIds: undefined };
    const { sent, outcome } = await drive(
      { live, desired, removable: () => Promise.resolve(() => true) },
      [failed(INTERNAL_ERROR), failed('kept refusal'), failed('base refusal')]
    );
    expect(sent).toHaveLength(3);
    expect((outcome as Error).message).toContain('base refusal');
    expect((outcome as Error).message).toContain('kept refusal');
  });

  it('no extra read for a type the ledger gives nothing to remove', async () => {
    let reads = 0;
    const { sent } = await drive({
      resourceType: 'AWS::Example::NoRows',
      readLiveModel: () => {
        reads++;
        return Promise.resolve(structuredClone(LIVE));
      },
    });
    expect(sent).toHaveLength(1);
    // The up-front pre-read, the named retry's, the undeclared-subtree one (go-to-k/cdkd#8873) and
    // the exclusive-sibling one (go-to-k/cdkd#9180); none for this pass.
    expect(reads).toBe(4);
  });

  it('a type with no kept row leaves the #8708 fallback as it was', async () => {
    const live = { ...LIVE, SecurityGroupIds: [] };
    const desired = { ...DESIRED, SecurityGroupIds: undefined };
    const { sent, outcome } = await drive({
      live,
      desired,
      resourceType: 'AWS::Example::NoRows',
      removable: () => Promise.resolve(() => true),
    });
    expect(outcome).toBe('ok');
    expect(sent).toEqual([[...PATCH, { op: 'remove', path: '/SecurityGroupIds' }], PATCH]);
  });
});

describe('keptUndeclaredRemovals (go-to-k/cdkd#8729)', () => {
  const KEPT = { verdict: 'kept-cfn-parity', measuredOn: '2026-12-20', evidence: '#8729' } as const;
  const table = new Map([
    [
      'T',
      {
        Kept: KEPT,
        Reset: { ...KEPT, verdict: 'reset' as const },
        Omitted: { ...KEPT, omitRemoval: 'CC refuses the remove' },
        Shaped: { ...KEPT, onlyWhileValue: { property: 'Shaped', values: ['v'] } },
        Beside: { ...KEPT, onlyWhileUndeclared: ['Sibling'] },
        Refused: { ...KEPT, verdict: 'refuse-cfn-fails' as const },
      },
    ],
  ]);
  const live = { Kept: 'v', Reset: 'v', Omitted: 'v', Shaped: 'v', Beside: 'v', Refused: 'v' };

  it('removes only a held, undeclared, untouched kept-cfn-parity member', () => {
    expect(keptUndeclaredRemovals('T', [], {}, live, table)).toEqual([
      { op: 'remove', path: '/Beside' },
      { op: 'remove', path: '/Kept' },
    ]);
    expect(keptUndeclaredRemovals('T', [], { Sibling: 1 }, live, table)).toEqual([
      { op: 'remove', path: '/Kept' },
    ]);
    expect(keptUndeclaredRemovals('T', [], { Kept: 'x', Beside: null }, live, table)).toEqual([
      { op: 'remove', path: '/Beside' },
    ]);
    for (const empty of ['', [], {}, null]) {
      expect(keptUndeclaredRemovals('T', [], {}, { Kept: empty }, table)).toEqual([]);
    }
    expect(
      keptUndeclaredRemovals('T', [{ op: 'replace', path: '/Kept/Inner', value: 1 }], {}, live, table)
    ).toEqual([{ op: 'remove', path: '/Beside' }]);
    expect(keptUndeclaredRemovals('Other', [], {}, live, table)).toEqual([]);
    expect(keptUndeclaredRemovals('T', [], {}, undefined, table)).toEqual([]);
  });
});

describe('CloudControlProvider.update wiring (go-to-k/cdkd#8729)', () => {
  const SCHEMA = {
    properties: Object.fromEntries(
      [...Object.keys(LIVE), 'VerifiedAccessEndpointId'].map((k) => [k, {}])
    ),
    required: ['VerifiedAccessGroupId', 'EndpointType', 'AttachmentType'],
    createOnlyProperties: ['/properties/EndpointType', '/properties/AttachmentType'],
    readOnlyProperties: ['/properties/VerifiedAccessEndpointId'],
    primaryIdentifier: ['/properties/VerifiedAccessEndpointId'],
  };
  const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
  const sentPatches = (): JsonPatchOp[][] =>
    mockCloudControlSend.mock.calls
      .map(([c]) => c as { input: { PatchDocument?: string } })
      .filter((c) => commandName(c) === 'UpdateResourceCommand')
      .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);

  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearReadOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    clearRemovableMembersCache();
    mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify(SCHEMA) });
    let updates = 0;
    let model: Bag = { ...LIVE, VerifiedAccessEndpointId: 'vae-1' };
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      switch (commandName(cmd)) {
        case 'UpdateResourceCommand':
          updates++;
          return Promise.resolve({ ProgressEvent: { RequestToken: `tok${updates}` } });
        case 'GetResourceRequestStatusCommand': {
          const token = (cmd as { input: { RequestToken: string } }).input.RequestToken;
          if (token === 'tok1') {
            return Promise.resolve({
              ProgressEvent: {
                OperationStatus: 'FAILED',
                ErrorCode: 'GeneralServiceException',
                StatusMessage: INTERNAL_ERROR,
              },
            });
          }
          // As measured: the policy disabled and cleared, the key kept.
          model = { ...model, PolicyEnabled: false };
          delete model['PolicyDocument'];
          return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'vae-1' } });
        }
        case 'GetResourceCommand':
          return Promise.resolve({
            ResourceDescription: { Identifier: 'vae-1', Properties: JSON.stringify(model) },
          });
        default:
          return Promise.resolve({});
      }
    });
  });

  it('a deploy removing the policy re-sends once without the undeclared SseSpecification', async () => {
    await new CloudControlProvider().update('Ep', 'vae-1', INJECTED_TYPE, DESIRED, {
      ...DESIRED,
      PolicyDocument: 'permit(principal,action,resource);',
      PolicyEnabled: true,
    });
    const patches = sentPatches();
    expect(patches).toHaveLength(2);
    expect(patches[0]).not.toContainEqual(REMOVE_SSE);
    expect(patches[1]).toContainEqual(REMOVE_SSE);
    const { getLogger } = await import('../../../src/utils/logger.js');
    const warn = getLogger().child('x').warn as ReturnType<typeof vi.fn>;
    expect(warn.mock.calls.some(([line]) => String(line).includes('go-to-k/cdkd#8729'))).toBe(true);
  });
});
