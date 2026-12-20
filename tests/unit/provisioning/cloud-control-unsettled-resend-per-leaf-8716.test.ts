import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import fc from 'fast-check';

// go-to-k/cdkd#8716: the unsettled-key re-send (go-to-k/cdkd#8098) sent the
// template's whole block, and Cloud Control applies a patch to the model it
// reads, so every member AWS filled in beyond the declared ones was dropped.
// An OpenSearch domain refused `add /EncryptionAtRestOptions {Enabled: true}`
// (its read model also holds `KmsKeyId`) `NotUpdatable` on every later deploy;
// a DynamoDB table's `RecoveryPeriodInDays` 10 went back to 35. The re-send
// now states only the declared leaves.

const mockCcSend = vi.fn();
const mockCfnSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: mockCfnSend },
  }),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import {
  declaredLeafOps,
  resender,
} from '../../../src/provisioning/cloud-control/unapplied-update.js';
import { JsonPatchGenerator } from '../../../src/provisioning/json-patch-generator.js';

type Bag = Record<string, unknown>;
type Op = { op: string; path: string; value?: unknown };
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const isObject = (v: unknown): v is Bag => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Apply a JSON Patch as Cloud Control does: to the model it reads, refusing an
 * `add` under an object the model lacks `noSuchPath` (measured in us-east-1 on
 * an `AWS::DynamoDB::Table`).
 */
function applyStrict(model: Bag, ops: readonly Op[]): Bag {
  const out = clone(model);
  for (const { op, path, value } of ops) {
    const segments = path
      .split('/')
      .slice(1)
      .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
    let target: Bag = out;
    for (const segment of segments.slice(0, -1)) {
      const next = target[segment];
      if (!isObject(next)) throw new Error(`[ADD Operation] noSuchPath in source, path provided: ${path}`);
      target = next;
    }
    const last = segments.at(-1)!;
    if (op === 'remove') delete target[last];
    else target[last] = clone(value);
  }
  return out;
}

const generator = new JsonPatchGenerator();

describe('declaredLeafOps', () => {
  it('one add per declared leaf where AWS holds the object; a list is a leaf; an empty object sends nothing', () => {
    const base = { x: 0, 'a/b~c': { y: [], k: 1 }, e: { f: 1 }, n: 'scalar' };
    expect(
      declaredLeafOps(['B'], { x: 1, 'a/b~c': { y: [{ z: 1 }] }, e: {}, n: { m: 1 }, u: undefined }, base)
    ).toEqual([
      { op: 'add', path: '/B/x', value: 1 },
      { op: 'add', path: '/B/a~1b~0c/y', value: [{ z: 1 }] },
      { op: 'add', path: '/B/n', value: { m: 1 } },
    ]);
    expect(declaredLeafOps(['S'], 'v', 'w')).toEqual([{ op: 'add', path: '/S', value: 'v' }]);
    // No object there in AWS: the whole value, never an add under it (noSuchPath).
    expect(declaredLeafOps(['S'], { a: { b: 1 } }, undefined)).toEqual([
      { op: 'add', path: '/S', value: { a: { b: 1 } } },
    ]);
  });
});

describe('resender over a block AWS filled in', () => {
  const declared = { EncryptionAtRestOptions: { Enabled: true }, Name: 'd' };
  const live = {
    EncryptionAtRestOptions: { Enabled: true, KmsKeyId: 'aws-es-key', EncryptionMode: 'DISK' },
    Name: 'd',
  };
  const names = new Set(['EncryptionAtRestOptions']);

  // A previous side showing no member beside the declared ones keeps the whole
  // append: a read that lagged a forward write may lack the objects a leaf
  // `add` needs, and Cloud Control refuses that `noSuchPath`.
  it('previous side equal to the declared value: appends the whole value', () => {
    // A revert to `{A: 1, Sub: {b: 1}}` read before the forward `{A: 2}` landed.
    const reverted = { X: { A: 1, Sub: { b: 1 } } };
    const patch = resender(generator, reverted, { unsettledProperties: new Set(['X']) })(clone(reverted));
    expect(patch).toEqual([{ op: 'add', path: '/X', value: { A: 1, Sub: { b: 1 } } }]);
    expect(applyStrict({ X: { A: 2 } }, patch)).toEqual(reverted);
  });

  it('previous side the engine\'s live read: the generator\'s whole add becomes the declared leaf', () => {
    const patch = resender(generator, declared, { unsettledProperties: names })(clone(live));
    expect(patch).toEqual([{ op: 'add', path: '/EncryptionAtRestOptions/Enabled', value: true }]);
    expect(applyStrict(live, patch)).toEqual(live);
  });

  it('a declared value AWS does not show keeps the generator\'s own op', () => {
    const patch = resender(generator, { ...declared, EncryptionAtRestOptions: { Enabled: false } }, { unsettledProperties: names })(clone(live));
    expect(patch).toEqual([
      { op: 'add', path: '/EncryptionAtRestOptions', value: { Enabled: false } },
    ]);
  });

  it('a name that is not unsettled keeps the generator\'s own op', () => {
    expect(resender(generator, declared, { unsettledProperties: new Set() })(clone(live))).toEqual([
      { op: 'add', path: '/EncryptionAtRestOptions', value: { Enabled: true } },
    ]);
  });

  // The class over any shape, through the previous side the engine hands an
  // unsettled name on a Cloud Control update (its live read):
  // whatever a template declares and whatever AWS fills in beside it, at any
  // depth, re-sending the declared value leaves every filled member as AWS
  // holds it and is never refused `noSuchPath`.
  it('property: a re-send over any filled-in model keeps every filled member', () => {
    const key = fc.constantFrom('A', 'B', 'c/d', 'e~f');
    const leaf = fc.oneof(fc.integer(), fc.string(), fc.boolean(), fc.array(fc.integer()));
    const tree = fc.letrec<{ node: unknown }>((tie) => ({
      node: fc.oneof(
        { depthSize: 'small' },
        leaf,
        fc.dictionary(key, tie('node'), { maxKeys: 3 })
      ),
    })).node;
    /**
     * `declared` with AWS-filled members at every nested object level (the
     * top level is the property bag: the engine's previous side holds only the
     * declared keys there); `drop` omits a nested `B` object.
     */
    const fill = (declared: unknown, extra: Bag, drop: boolean, depth = 0): unknown =>
      isObject(declared)
        ? {
            ...(depth > 0 ? extra : {}),
            ...Object.fromEntries(
              Object.entries(declared)
                .filter(([k, v]) => !(drop && depth > 0 && k === 'B' && isObject(v)))
                .map(([k, v]) => [k, fill(v, extra, drop, depth + 1)])
            ),
          }
        : declared;
    /** What AWS holds after the declared leaves land: `live` with each one written. */
    const landed = (live: unknown, declared: unknown): unknown =>
      isObject(declared) && isObject(live)
        ? {
            ...live,
            ...Object.fromEntries(
              Object.entries(declared).map(([k, v]) => [k, landed(live[k], v)])
            ),
          }
        : declared;
    fc.assert(
      fc.property(
        fc.dictionary(key, tree, { minKeys: 1, maxKeys: 3 }),
        fc.dictionary(fc.constantFrom('Filled', 'Kms'), leaf, { maxKeys: 2 }),
        fc.boolean(),
        (declared, extra, drop) => {
          const unsettled = new Set(Object.keys(declared));
          // The engine's live read, which may lack a declared nested object.
          const live = fill(declared, extra, drop) as Bag;
          const fromLive = resender(generator, declared, { unsettledProperties: unsettled })(clone(live));
          expect(applyStrict(live, fromLive)).toEqual(landed(live, declared));
        }
      )
    );
  });
});

describe('CloudControlProvider.update re-sending an unsettled block', () => {
  const TYPE = 'AWS::Demo::Domain';
  let visible: Bag;
  let patches: Op[][];

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    clearCreateOnlyPropertiesCache();
    mockCcSend.mockReset();
    mockCfnSend.mockReset();
    patches = [];
    visible = {
      EncryptionAtRestOptions: { Enabled: true, KmsKeyId: 'aws-es-key', EncryptionMode: 'DISK' },
      DomainName: 'd',
    };
    mockCfnSend.mockResolvedValue({
      Schema: JSON.stringify({
        properties: {},
        createOnlyProperties: [],
        writeOnlyProperties: [],
        readOnlyProperties: ['/properties/Id'],
        primaryIdentifier: ['/properties/Id'],
      }),
    });
    let status: Bag = { OperationStatus: 'SUCCESS' };
    mockCcSend.mockImplementation(async (command: { constructor: { name: string }; input: Bag }) => {
      switch (command.constructor.name) {
        case 'UpdateResourceCommand': {
          const ops = JSON.parse(String(command.input['PatchDocument'])) as Op[];
          patches.push(ops);
          const next = applyStrict(visible, ops);
          // The OpenSearch handler refuses a KMS key change on a live domain.
          const kms = (m: Bag) => (m['EncryptionAtRestOptions'] as Bag | undefined)?.['KmsKeyId'];
          if (kms(next) !== kms(visible)) {
            status = {
              OperationStatus: 'FAILED',
              ErrorCode: 'NotUpdatable',
              StatusMessage: `Resource of type '${TYPE}' with identifier 'd' is not updatable with parameters provided.`,
            };
          } else {
            visible = next;
            status = { OperationStatus: 'SUCCESS' };
          }
          return { ProgressEvent: { RequestToken: 'tok', OperationStatus: 'IN_PROGRESS' } };
        }
        case 'GetResourceRequestStatusCommand':
          return { ProgressEvent: status };
        case 'GetResourceCommand':
          return { ResourceDescription: { Properties: JSON.stringify({ Id: 'd', ...visible }) } };
        default:
          return {};
      }
    });
  });

  // The engine hands an unsettled name's previous side as its live read
  // (`settleUnsettledPrevious`): Cloud Control always has one.
  it('the restored template deploys and keeps the AWS-filled KMS key', async () => {
    const previousOf = () => clone(visible);
    const declared = { EncryptionAtRestOptions: { Enabled: true }, DomainName: 'd' };
    const provider = new CloudControlProvider();
    provider.sleep = async (ms: number) => {
      vi.setSystemTime(Date.now() + ms);
    };
    await provider.update('Dom', 'd', TYPE, declared, previousOf(), {
      unsettledProperties: new Set(['EncryptionAtRestOptions']),
    });
    expect(patches).toEqual([
      [{ op: 'add', path: '/EncryptionAtRestOptions/Enabled', value: true }],
    ]);
    expect(visible['EncryptionAtRestOptions']).toEqual({
      Enabled: true,
      KmsKeyId: 'aws-es-key',
      EncryptionMode: 'DISK',
    });
  });
});
