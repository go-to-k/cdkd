/**
 * go-to-k/cdkd#8642, the generated invariant over the Cloud Control update
 * route: a handler can apply part of a patch and then fail (SNS writes one
 * subscription attribute per call; an API Gateway method's handler deletes the
 * method and then fails to put it back). Whatever the previous and desired
 * bags, whatever the patch's ops (`add` / `replace` / `remove`), and however the
 * request ends, `CloudControlProvider.update` marks unsettled EXACTLY the
 * top-level keys of every patch Cloud Control accepted whose wait did not
 * succeed — and nothing when the update succeeded, when `UpdateResource`
 * refused it synchronously (no handler ran), or when the handler said the
 * resource was not there (`NotFound`: it changed nothing) or refused the patch
 * while validating it (`NotUpdatable`, go-to-k/cdkd#8750).
 *
 * Driven through the real provider and its real patch generation, with the
 * Cloud Control client faked at the SDK boundary.
 *
 * The property twin of `specs/tla/failed-update-revert`'s `MarkSent`.
 *
 * CDKD_PBT_SEED explores another seed and CDKD_PBT_RUNS sets the run count.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import fc from 'fast-check';

const mockCloudControlSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudFormation: { send: vi.fn() },
    dynamoDB: { send: vi.fn() },
    apiGateway: { send: vi.fn() },
    cloudFront: { send: vi.fn() },
    lambda: { send: vi.fn() },
    eventBridge: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => child),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { patchTouchedTopLevelKeys } from '../../../src/provisioning/cloud-control/failed-update-marks.js';

// A fixed default seed (specs/tla/VERIFICATION.md): the floors below hold for it.
const seed = process.env['CDKD_PBT_SEED'] ? Number(process.env['CDKD_PBT_SEED']) : 8642;
const numRuns = process.env['CDKD_PBT_RUNS'] ? Number(process.env['CDKD_PBT_RUNS']) : 100;

const TYPE = 'AWS::SNS::Subscription';
const KEYS = ['FilterPolicy', 'FilterPolicyScope', 'RawMessageDelivery', 'RedrivePolicy'] as const;

/** How ONE `UpdateResource` send ends (each send of an update draws its own). */
type Outcome =
  | { kind: 'success' }
  | { kind: 'refused'; namesMissing: boolean } // UpdateResource throws: no token, no handler
  | { kind: 'failed'; code: string } // the handler's FAILED event
  | { kind: 'missing' }; // a FAILED event naming a declared key as missing (#8181 re-send)

const outcomeArb: fc.Arbitrary<Outcome> = fc.oneof(
  fc.constant<Outcome>({ kind: 'success' }),
  fc.boolean().map((namesMissing): Outcome => ({ kind: 'refused', namesMissing })),
  fc.constant<Outcome>({ kind: 'missing' }),
  fc
    .constantFrom(
      'InvalidRequest',
      'GeneralServiceException',
      'HandlerInternalFailure',
      'ServiceInternalError',
      'NotFound',
      'NotUpdatable'
    )
    .map((code): Outcome => ({ kind: 'failed', code }))
);

const valueArb = fc.oneof(
  fc.constantFrom('a', 'b', 'MessageBody', 'MessageAttributes'),
  fc.boolean(),
  fc.record({ a: fc.array(fc.constantFrom('x', 'y'), { maxLength: 2 }) })
);

const bagArb = fc
  .subarray([...KEYS])
  .chain((keys) =>
    fc.tuple(...keys.map((key) => valueArb.map((value) => [key, value] as const)))
  )
  .map((entries) => Object.fromEntries(entries) as Record<string, unknown>);

/**
 * Unchanged on both sides. `DeliveryPolicy` is declared, mutable and absent
 * from the live read below, so a refusal naming it as missing makes the
 * update re-send it (go-to-k/cdkd#8181): a second send with its own outcome.
 */
const BASE = {
  TopicArn: 'arn:aws:sns:us-east-1:123456789012:t',
  Protocol: 'sqs',
  DeliveryPolicy: { healthyRetryPolicy: { numRetries: 3 } },
};
const MISSING = '#: required key [DeliveryPolicy] not found';

interface Sent {
  ops: Array<{ op: string; path: string }>;
  outcome: Outcome;
}

/** The oracle's own reading of a patch's top-level keys (not production's helper). */
function touchedKeys(ops: Sent['ops']): string[] {
  return ops
    .filter((o) => o.op === 'add' || o.op === 'replace' || o.op === 'remove')
    .map((o) => o.path.split('/')[1]!.split('~1').join('/').split('~0').join('~'))
    .filter((key) => key !== '');
}

/** Whether a send's own wait ended in anything the mark rule marks for. */
function marksFor(outcome: Outcome): boolean {
  if (outcome.kind === 'missing') return true;
  // #8750: NotUpdatable is the handler's validation refusal: nothing applied.
  return outcome.kind === 'failed' && outcome.code !== 'NotFound' && outcome.code !== 'NotUpdatable';
}

function fakeCloudControl(
  outcomes: readonly Outcome[],
  previous: Record<string, unknown>,
  sent: Sent[]
): void {
  mockCloudControlSend.mockImplementation(
    (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = command.constructor.name;
      if (name === 'UpdateResourceCommand') {
        const ops = JSON.parse(String(command.input['PatchDocument'])) as Sent['ops'];
        const outcome = outcomes[Math.min(sent.length, outcomes.length - 1)]!;
        sent.push({ ops, outcome });
        if (outcome.kind === 'refused') {
          const text = `Model validation failed${outcome.namesMissing ? ` (${MISSING})` : ''}`;
          return Promise.reject(Object.assign(new Error(text), { name: 'ValidationException' }));
        }
        return Promise.resolve({ ProgressEvent: { RequestToken: `tok-${sent.length - 1}` } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        const index = Number(String(command.input['RequestToken']).slice('tok-'.length));
        const outcome = sent[index]!.outcome;
        if (outcome.kind === 'failed' || outcome.kind === 'missing') {
          const code = outcome.kind === 'failed' ? outcome.code : 'InvalidRequest';
          return Promise.resolve({
            ProgressEvent: {
              OperationStatus: 'FAILED',
              TypeName: TYPE,
              ErrorCode: code,
              StatusMessage: outcome.kind === 'missing' ? MISSING : `handler ${code}`,
            },
          });
        }
        return Promise.resolve({
          ProgressEvent: { OperationStatus: 'SUCCESS', TypeName: TYPE, Identifier: 'sub-arn' },
        });
      }
      if (name === 'GetResourceCommand') {
        const { DeliveryPolicy: _absent, ...live } = { ...BASE, ...previous };
        return Promise.resolve({
          ResourceDescription: { Identifier: 'sub-arn', Properties: JSON.stringify(live) },
        });
      }
      return Promise.resolve({});
    }
  );
}

describe('a Cloud Control update that does not succeed marks what it sent (go-to-k/cdkd#8642)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new CloudControlProvider();
    (provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = () =>
      Promise.resolve();
  });

  it('marks exactly the touched keys of each accepted patch whose own wait failed (generated)', async () => {
    const reached = { marked: 0, multiSend: 0, refusedThenAccepted: 0, failedThenSucceeded: 0 };
    await fc.assert(
      fc.asyncProperty(
        bagArb,
        bagArb,
        fc.array(outcomeArb, { minLength: 1, maxLength: 3 }),
        async (previous, desired, outcomes) => {
          const sent: Sent[] = [];
          fakeCloudControl(outcomes, previous, sent);
          const marks = new Set<string>();
          const result = await provider
            .update(
              'S',
              'sub-arn',
              TYPE,
              { ...BASE, ...desired },
              { ...BASE, ...previous },
              { markUnsettled: (key: string) => marks.add(key) }
            )
            .then(
              () => 'ok' as const,
              () => 'threw' as const
            );
          // The mark never swallows a failure: the update throws iff its last send failed.
          if (sent.length > 0) {
            expect(result).toBe(sent.at(-1)!.outcome.kind === 'success' ? 'ok' : 'threw');
          }
          const expected = new Set(
            sent.filter((s) => marksFor(s.outcome)).flatMap((s) => touchedKeys(s.ops))
          );
          expect(marks).toEqual(expected);
          if (marks.size > 0) reached.marked++;
          if (sent.length > 1) {
            reached.multiSend++;
            if (sent[0]!.outcome.kind === 'refused') reached.refusedThenAccepted++;
            if (marksFor(sent[0]!.outcome) && sent.at(-1)!.outcome.kind === 'success') {
              reached.failedThenSucceeded++;
            }
          }
        }
      ),
      { numRuns, seed }
    );
    // The generator reached the cases the invariant is about, re-sends included.
    expect(reached.marked).toBeGreaterThan(0);
    expect(reached.multiSend).toBeGreaterThan(0);
    expect(reached.refusedThenAccepted).toBeGreaterThan(0);
    expect(reached.failedThenSucceeded).toBeGreaterThan(0);
  });

  it('the issue\'s SNS patch: both removed keys are marked when the handler fails on the second', async () => {
    const sent: Sent[] = [];
    const previous = { FilterPolicy: { a: ['b'] }, FilterPolicyScope: 'MessageBody' };
    fakeCloudControl([{ kind: 'failed', code: 'InvalidRequest' }], previous, sent);
    const marks = new Set<string>();
    await expect(
      provider.update('S', 'sub-arn', TYPE, { ...BASE }, { ...BASE, ...previous }, {
        markUnsettled: (key: string) => marks.add(key),
      })
    ).rejects.toThrow();
    expect(sent[0]!.ops.map((op) => op.op)).toEqual(['remove', 'remove']);
    expect(marks).toEqual(new Set(['FilterPolicy', 'FilterPolicyScope']));
  });
});

describe('patchTouchedTopLevelKeys (go-to-k/cdkd#8642)', () => {
  it('counts a removal as a write, decodes JSON-pointer escapes, and ignores test/move ops', () => {
    expect(
      patchTouchedTopLevelKeys([
        { op: 'remove', path: '/FilterPolicy' },
        { op: 'add', path: '/A~1B/x' },
        { op: 'replace', path: '/C~0D' },
        { op: 'test', path: '/E' },
        { op: 'add', path: '' },
      ])
    ).toEqual(['FilterPolicy', 'A/B', 'C~D']);
  });
});
