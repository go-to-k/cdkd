/**
 * go-to-k/cdkd#9131: an unsettled object goes out member by member; where AWS stores a declared
 * member under other names it refuses that, and the whole object must follow. The property twin of
 * `specs/tla/failed-update-revert`'s `WholeOnRefusal`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';

const mockCcSend = vi.fn();
const mockCfnSend = vi.fn();
const logged: string[] = [];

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

vi.mock('../../../src/utils/logger.js', () => {
  const push = (line: unknown): void => void logged.push(String(line));
  const child: Record<string, unknown> = { debug: push, info: push, warn: push, error: push };
  child['child'] = () => child;
  return { getLogger: () => child };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { isOpaqueHandlerFailure } from '../../../src/deployment/retryable-errors/fresh-principal-provenance.js';
import {
  noteRefusal,
  objectResendOf,
  resendingRefusedObjectsWhole,
  respelledWatch,
} from '../../../src/provisioning/cloud-control/whole-object-resend.js';
import { holdsRespelledMembers } from '../../../src/provisioning/cloud-control/unapplied-update.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import {
  interruptWatchTestSeam,
  isInterruptedWaitError,
  resetInterruptWatchLatch,
} from '../../../src/provisioning/interrupt-watch.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../src/types/resource.js';

type Bag = Record<string, unknown>;
type Op = { op: string; path: string; value?: unknown };
type Refusal = { code: string; message: string };
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const TYPE = 'AWS::Athena::DataCatalog';
const ARN = (name: string): string => `arn:aws:lambda:us-east-1:123456789012:function:${name}`;
const BOTH =
  'Lambda catalogs require that either the metadata-function and record-function parameters or the function parameter be set, but not both.';

function applied(model: Bag, ops: readonly Op[]): Bag {
  const out = clone(model);
  for (const { op, path, value } of ops) {
    const tokens = path.split('/').slice(1);
    let target = out;
    for (const token of tokens.slice(0, -1)) target = target[token] as Bag;
    if (op === 'remove') delete target[tokens.at(-1)!];
    else target[tokens.at(-1)!] = clone(value);
  }
  return out;
}

/** Athena: refuses `function` beside the pair, stores it as the pair, and fills in `catalog`. */
function athena(model: Bag): Bag | Refusal {
  const { function: fn, ...rest } = (model['Parameters'] ?? {}) as Record<string, string>;
  if (fn === undefined) return model;
  if ('metadata-function' in rest || 'record-function' in rest) {
    return { code: 'InvalidRequest', message: BOTH };
  }
  if (!fn.startsWith('arn:')) {
    return { code: 'InvalidRequest', message: `Invalid Lambda ARN: ${fn}` };
  }
  return { ...model, Parameters: { ...rest, 'metadata-function': fn, 'record-function': fn, catalog: 'c' } };
}

const isRefusal = (answer: Bag | Refusal): answer is Refusal => 'code' in answer;

describe('an unsettled object whose declared member AWS stores under other names (#9131)', () => {
  let held: Bag;
  let patches: Op[][];
  let handler: (model: Bag) => Bag | Refusal;
  let onRead: () => void;
  let sending: Promise<void> | undefined;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    clearCreateOnlyPropertiesCache();
    mockCcSend.mockReset();
    mockCfnSend.mockReset();
    logged.length = 0;
    patches = [];
    handler = athena;
    onRead = () => undefined;
    sending = undefined;
    mockCfnSend.mockResolvedValue({
      Schema: JSON.stringify({
        properties: {},
        createOnlyProperties: ['/properties/Name'],
        writeOnlyProperties: [],
        readOnlyProperties: [],
        primaryIdentifier: ['/properties/Name'],
      }),
    });
    let status: Bag = {};
    mockCcSend.mockImplementation(async (command: { constructor: { name: string }; input: Bag }) => {
      switch (command.constructor.name) {
        case 'UpdateResourceCommand': {
          const ops = JSON.parse(String(command.input['PatchDocument'])) as Op[];
          patches.push(ops);
          await sending;
          const answer = handler(applied(held, ops));
          if (isRefusal(answer)) {
            status = {
              OperationStatus: 'FAILED',
              ErrorCode: answer.code,
              StatusMessage: answer.message,
            };
          } else {
            held = answer;
            status = { OperationStatus: 'SUCCESS' };
          }
          return { ProgressEvent: { RequestToken: 'tok', OperationStatus: 'IN_PROGRESS' } };
        }
        case 'GetResourceRequestStatusCommand':
          return { ProgressEvent: status };
        case 'GetResourceCommand':
          onRead();
          return { ResourceDescription: { Properties: JSON.stringify(held) } };
        default:
          return {};
      }
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const stored = (fn: string): Bag => ({
    Name: 'c',
    Type: 'LAMBDA',
    Parameters: { 'metadata-function': fn, 'record-function': fn, catalog: 'c' },
  });
  const declaring = (parameters: Bag): Bag => ({
    Name: 'c',
    Type: 'LAMBDA',
    Parameters: parameters,
  });

  /** The engine hands an unsettled name's previous side as its live read. */
  async function update(desired: Bag, context: Partial<UpdateContext> = {}): Promise<ResourceUpdateResult> {
    const provider = new CloudControlProvider();
    provider.sleep = async (ms: number) => {
      vi.setSystemTime(Date.now() + ms);
    };
    const previous = { ...desired, ...clone(held) };
    return provider.update('Cat', 'c', TYPE, desired, previous, {
      unsettledProperties: new Set(['Parameters']),
      markUnsettled: () => undefined,
      ...context,
    });
  }

  const memberwise = (fn: string): Op[] => [{ op: 'add', path: '/Parameters/function', value: fn }];
  const whole = (parameters: Bag): Op[] => [{ op: 'add', path: '/Parameters', value: parameters }];

  it.each([
    ['the unchanged template', ARN('one'), {}],
    ['another valid function', ARN('two'), {}],
    ['a rollback', ARN('one'), { replayingState: true }],
  ] as const)('%s: the refused member is followed by the whole object', async (_what, fn, context) => {
    held = stored(ARN('one'));
    const result = await update(declaring({ function: fn }), context);
    expect(patches).toEqual([memberwise(fn), whole({ function: fn })]);
    // The read-back never shows `function`: without this the mark would stay for good.
    expect(result.confirmedLists).toEqual(['Parameters']);
    expect(held).toEqual(stored(fn));
  });

  it('a function changed outside cdkd is put back', async () => {
    held = stored(ARN('outside'));
    await update(declaring({ function: ARN('one') }));
    expect(held).toEqual(stored(ARN('one')));
  });

  it('a write that lands late, under the other names, is not confirmed', async () => {
    held = stored(ARN('one'));
    let accepted = 0;
    handler = (model) => {
      const answer = athena(model);
      if (!isRefusal(answer)) accepted += 1;
      return answer;
    };
    const start = Date.now();
    onRead = () => {
      if (accepted > 0 && Date.now() - start > 30_000) held = stored(ARN('late'));
    };
    const result = await update(declaring({ function: ARN('one') }));
    expect(held).toEqual(stored(ARN('late')));
    expect(result.confirmedLists).toBeUndefined();
  });

  it('a whole object AWS accepts and does not apply stays unsettled', async () => {
    held = stored(ARN('one'));
    handler = (model) => {
      const answer = athena(model);
      return isRefusal(answer) ? answer : stored(ARN('one'));
    };
    const result = await update(declaring({ function: ARN('two') }));
    expect(patches).toHaveLength(2);
    expect(result.confirmedLists).toBeUndefined();
  });

  it('nor when AWS applies it to only one of the two names', async () => {
    held = stored(ARN('one'));
    handler = (model) => {
      const answer = athena(model);
      return isRefusal(answer)
        ? answer
        : declaring({ ...(stored(ARN('two'))['Parameters'] as Bag), 'record-function': ARN('one') });
    };
    const result = await update(declaring({ function: ARN('two') }));
    expect(patches).toHaveLength(2);
    expect(result.confirmedLists).toBeUndefined();
  });

  it('leaves the object an ordinary update leaves, a member added outside cdkd included', async () => {
    const withExtra = declaring({ ...(stored(ARN('one'))['Parameters'] as Bag), extra: 'x' });
    const desired = declaring({ function: ARN('two') });
    held = clone(withExtra);
    await update(desired, { unsettledProperties: undefined });
    const ordinary = { held, patch: patches.at(-1) };
    held = clone(withExtra);
    await update(desired);
    expect({ held, patch: patches.at(-1) }).toEqual(ordinary);
    expect(held).toEqual(stored(ARN('two')));
  });

  it.each([
    ['both names agree', { fn: 'A' }, { 'm-fn': 'A', 'r-fn': 'A' }, true],
    ['both agree beside a member AWS fills in', { fn: 'A' }, { 'm-fn': 'A', 'r-fn': 'A', catalog: 'c' }, true],
    ['one name is stale', { fn: 'A' }, { 'm-fn': 'A', 'r-fn': 'B', catalog: 'c' }, false],
    ['the other name is stale', { fn: 'A' }, { 'm-fn': 'B', 'r-fn': 'A' }, false],
    ['a stale name in another case', { fn: 'A' }, { 'm-fn': 'A', recordFn: 'B' }, false],
    ['no name has the value', { fn: 'A' }, { 'm-fn': 'B', 'r-fn': 'B' }, false],
    ['nothing is held', { fn: 'A' }, {}, false],
    ['one unrelated name holds it', { fn: 'A' }, { arn: 'A' }, true],
    ['one of two unrelated names holds it', { fn: 'A' }, { arn: 'A', other: 'x' }, false],
    ['the declared name is shown beside a filled member', { fn: 'A' }, { fn: 'A', catalog: 'c' }, true],
    ['two members are respelled', { fn: 'A', key: 'B' }, { 'm-fn': 'A', 'm-key': 'B' }, true],
    ['only one of two is held', { fn: 'A', key: 'B' }, { 'm-fn': 'A' }, false],
    ['a shown member and a respelled one', { fn: 'A', s: '1' }, { 'm-fn': 'A', s: '1' }, true],
    ['one level down, stale', { o: { fn: 'A' } }, { o: { 'm-fn': 'A', 'r-fn': 'B' } }, false],
    ['one level down, agreeing', { o: { fn: 'A' } }, { o: { 'm-fn': 'A' }, extra: 'x' }, true],
  ])('counts as held or not: %s', (_what, sent, live, expected) => {
    expect(holdsRespelledMembers(sent, live)).toBe(expected);
  });

  it('nor when the values differ only in case', async () => {
    held = stored(ARN('one'));
    handler = (model) => {
      const answer = athena(model);
      return isRefusal(answer) ? answer : stored(ARN('one'));
    };
    const result = await update(declaring({ function: ARN('One') }));
    expect(result.confirmedLists).toBeUndefined();
  });

  it('keeps an opaque second refusal as AWS sent it, which the caller retries for a new role', async () => {
    held = stored(ARN('one'));
    let sends = 0;
    handler = (model) =>
      ++sends === 1 ? athena(model) : { code: 'InvalidRequest', message: 'Invalid request provided' };
    const error = await update(declaring({ function: ARN('one') })).catch((e: unknown) => e);
    expect(patches).toHaveLength(2);
    expect(isOpaqueHandlerFailure(error)).toBe(true);
  });

  it('hides the account in a first request refused at once', async () => {
    held = stored(ARN('one'));
    let sends = 0;
    handler = () => {
      if (++sends > 1) return { code: 'InvalidRequest', message: 'The second one is refused.' };
      throw Object.assign(new Error(`both set on ${ARN('one')}`), { name: 'ValidationException' });
    };
    const error = await update(declaring({ function: ARN('one') })).catch((e: unknown) => e);
    expect((error as Error).message).toContain('both set on');
    expect((error as Error).message).not.toContain('123456789012');
  });

  it('a nested object accepted and not applied stays unsettled', async () => {
    const nested = (inner: Bag): Bag => declaring({ inner });
    held = nested(stored(ARN('one'))['Parameters'] as Bag);
    const before = clone(held);
    handler = (model) => {
      const answer = athena({ Parameters: (model['Parameters'] as Bag)['inner'] });
      return isRefusal(answer) ? answer : before;
    };
    const result = await update(nested({ function: ARN('two') }));
    expect(patches).toHaveLength(2);
    expect(result.confirmedLists).toBeUndefined();
  });

  it('a member respelled one level down is found and confirmed', async () => {
    const nested = (inner: Bag): Bag => declaring({ inner });
    handler = (model) => {
      const answer = athena({ Parameters: (model['Parameters'] as Bag)['inner'] });
      return isRefusal(answer) ? answer : nested(answer['Parameters'] as Bag);
    };
    held = nested(stored(ARN('one'))['Parameters'] as Bag);
    const result = await update(nested({ function: ARN('two') }));
    expect(patches.map((ops) => ops[0]!.path)).toEqual(['/Parameters/inner/function', '/Parameters']);
    expect(result.confirmedLists).toEqual(['Parameters']);
  });

  it('is confirmed although another property never holds', async () => {
    held = { ...stored(ARN('one')), Description: 'old' };
    handler = (model) => {
      const answer = athena(model);
      return isRefusal(answer) ? answer : { ...answer, Description: 'old' };
    };
    const desired = { ...declaring({ function: ARN('one') }), Description: 'new' };
    const result = await update(desired, {
      unsettledProperties: new Set(['Description', 'Parameters']),
    });
    expect(result.leftUnsettled).toEqual(['Description']);
    expect(result.confirmedLists).toEqual(['Parameters']);
  });

  it('is timed to the last read, not to the end of a later re-send', () => {
    const update = {};
    const watch = respelledWatch(update, { P: { a: '1' } });
    objectResendOf(update, TYPE);
    return resendingRefusedObjectsWhole(
      update,
      () => {
        objectResendOf(update, TYPE)[1]('P');
        const sent = noteRefusal(
          update,
          Object.assign(new Error('Only one of these members can be set.'), {
            name: 'ValidationException',
          })
        );
        return Promise.reject(sent as Error);
      },
      () => undefined
    ).catch(() => {
      watch.see({ P: { b: '1' } }, 1_000);
      watch.see({ P: { b: '1' } }, 60_999);
      expect(watch.held(60_000)).toEqual([]);
      watch.see(undefined, 90_000);
      expect(watch.held(60_000)).toEqual([]);
      watch.see({ P: { b: '1' } }, 90_000);
      expect(watch.held(60_000)).toEqual(['P']);
    });
  });

  it('nothing more is sent once the deadline passed', async () => {
    held = stored(ARN('one'));
    sending = new Promise((resolve) => setTimeout(resolve, 100));
    const run = withResourceDeadline(() => update(declaring({ function: ARN('one') })), {
      warnAfterMs: 10,
      timeoutMs: 20,
      onTimeout: () => new Error('out of time'),
    });
    await expect(run).rejects.toThrow('out of time');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(patches).toEqual([memberwise(ARN('one'))]);
  });

  it('nothing more is sent after Ctrl-C', async () => {
    held = stored(ARN('one'));
    const other = (): void => undefined;
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    process.on('SIGINT', other);
    handler = (model) => {
      process.emit('SIGINT');
      return athena(model);
    };
    try {
      await expect(update(declaring({ function: ARN('one') }))).rejects.toThrow();
      expect(patches).toEqual([memberwise(ARN('one'))]);
    } finally {
      process.off('SIGINT', other);
      delete interruptWatchTestSeam.commandOwnsInterrupts;
      resetInterruptWatchLatch();
    }
  });

  it('nothing more is sent when Ctrl-C comes while the re-send reads the resource', async () => {
    held = stored(ARN('one'));
    const other = (): void => undefined;
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    process.on('SIGINT', other);
    let during = 0;
    onRead = () => {
      if (!logged.some((line) => line.includes('re-sending Parameters whole'))) return;
      during += 1;
      if (during === 1) process.emit('SIGINT');
    };
    try {
      await expect(update(declaring({ function: ARN('one') }))).rejects.toThrow(BOTH);
      expect(during).toBeGreaterThan(0);
      expect(patches).toEqual([memberwise(ARN('one'))]);
    } finally {
      process.off('SIGINT', other);
      delete interruptWatchTestSeam.commandOwnsInterrupts;
      resetInterruptWatchLatch();
    }
  });

  it('a value AWS refuses either way reports both answers, after one more request', async () => {
    held = stored(ARN('one'));
    const error = await update(declaring({ function: 'not-an-arn' })).catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/^UPDATE failed for Cat: Invalid Lambda ARN: not-an-arn/);
    expect((error as Error).message).toContain(BOTH);
    expect(patches).toEqual([memberwise('not-an-arn'), whole({ function: 'not-an-arn' })]);
    expect(held).toEqual(stored(ARN('one')));
  });

  it('a member that was only not applied goes out alone, and the AWS-filled one stays', async () => {
    handler = (model) => model;
    held = declaring({ filled: 'by AWS' });
    const result = await update(declaring({ function: ARN('one') }));
    expect(patches).toEqual([memberwise(ARN('one'))]);
    expect(result.confirmedLists).toBeUndefined();
    expect(held).toEqual(declaring({ filled: 'by AWS', function: ARN('one') }));
  });

  it('a re-send of the confirmation keeps the whole object', async () => {
    held = { ...stored(ARN('one')), Description: 'old' };
    let accepted = 0;
    handler = (model) => {
      const answer = athena(model);
      // Applied late: only the second accepted request shows the description.
      return isRefusal(answer) || ++accepted > 1 ? answer : { ...answer, Description: 'old' };
    };
    const desired = { ...declaring({ function: ARN('one') }), Description: 'new' };
    await update(desired, { unsettledProperties: new Set(['Description', 'Parameters']) });
    expect(patches.map((ops) => ops.map((op) => op.path).sort())).toEqual([
      ['/Description', '/Parameters/function'],
      ['/Description', '/Parameters'],
      ['/Description', '/Parameters'],
    ]);
    expect(held).toEqual({ ...stored(ARN('one')), Description: 'new' });
  });

  it('that re-send is not made when Ctrl-C comes while it reads the resource', async () => {
    held = { ...stored(ARN('one')), Description: 'old' };
    handler = (model) => {
      const answer = athena(model);
      return isRefusal(answer) ? answer : { ...answer, Description: 'old' };
    };
    const other = (): void => undefined;
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    process.on('SIGINT', other);
    let sent = false;
    onRead = () => {
      if (sent || !logged.some((line) => line.includes('sending the update again (re-send 1'))) return;
      sent = true;
      process.emit('SIGINT');
    };
    const desired = { ...declaring({ function: ARN('one') }), Description: 'new' };
    try {
      const error = await update(desired, {
        unsettledProperties: new Set(['Description', 'Parameters']),
      }).catch((e: unknown) => e);
      expect(sent).toBe(true);
      expect(isInterruptedWaitError(error)).toBe(true);
      expect(patches).toHaveLength(2);
    } finally {
      process.off('SIGINT', other);
      delete interruptWatchTestSeam.commandOwnsInterrupts;
      resetInterruptWatchLatch();
    }
  });

  it('without the unsettled mark the whole object goes out at once', async () => {
    held = stored(ARN('one'));
    const context = { unsettledProperties: undefined, desiredFromAwsReadback: true };
    await update(declaring({ function: ARN('one') }), context);
    expect(patches).toEqual([whole({ function: ARN('one') })]);
  });

  it('no log line shows a member value', async () => {
    held = stored(ARN('one'));
    await update(declaring({ function: ARN('s3cr3t') }), {
      maskSecrets: (text: string) => text.replaceAll('s3cr3t', '***'),
    });
    expect(patches).toHaveLength(2);
    expect(logged.some((line) => line.includes('re-sending Parameters whole'))).toBe(true);
    expect(logged.filter((line) => line.includes('s3cr3t'))).toEqual([]);
  });

  it.each([
    ['a throttle', 'Throttling', 'Rate exceeded'],
    ['a transient refusal', 'InvalidRequest', 'Rate exceeded'],
    ['a principal not visible yet', 'InvalidRequest', 'The role defined for the function cannot be assumed by Lambda.'],
    ['an immutable member', 'NotUpdatable', 'not updatable with parameters provided'],
    ['a denied call', 'AccessDenied', 'not allowed'],
    ['a 429 in the text', 'GeneralServiceException', 'Too Many Requests (Status Code: 429)'],
    ['a relayed denial', 'GeneralServiceException', 'User x is not authorized to perform: y'],
    ['an opaque failure', 'InvalidRequest', 'Invalid request provided'],
    ['a relayed error code', 'GeneralServiceException', 'Error Code: AccessDeniedException'],
    ['a relayed 403', 'GeneralServiceException', 'Access Denied (Status Code: 403)'],
    ['an internal failure', 'InternalFailure', 'Internal Failure'],
  ])('%s is not answered with the whole object', async (_what, code, message) => {
    held = stored(ARN('one'));
    handler = () => ({ code, message });
    await expect(update(declaring({ function: ARN('one') }))).rejects.toThrow(message);
    expect(patches.every((ops) => ops[0]!.path === '/Parameters/function')).toBe(true);
  });

  it('property: the whole object follows only a refused member-by-member request it differs from', async () => {
    const name = fc.constantFrom('a', 'b', 'c', 'd');
    let recovered = 0;
    const members = fc.dictionary(name, fc.constantFrom('1', '2'), { maxKeys: 4 });
    await fc.assert(
      fc.asyncProperty(
        fc.dictionary(name, fc.constantFrom('1', '2'), { minKeys: 1, maxKeys: 4 }),
        members,
        fc.uniqueArray(name, { minLength: 2, maxLength: 2 }),
        async (declared, live, exclusive) => {
          // A service that refuses a request leaving more than one of `exclusive` set.
          const refuses = (parameters: Bag): boolean =>
            new Set(exclusive.filter((member) => member in parameters)).size > 1;
          handler = (model) =>
            refuses(model['Parameters'] as Bag) ? { code: 'InvalidRequest', message: 'Only one of these members can be set.' } : model;
          held = declaring(live);
          patches = [];
          const outcome = await update(declaring(declared)).then(
            () => 'ok',
            () => 'refused'
          );
          const first = patches[0]!;
          const sentWhole = first.some((op) => op.path === '/Parameters');
          const afterFirst = applied(declaring(live), first)['Parameters'] as Bag;
          if (!refuses(afterFirst)) {
            // Main's request, and nothing more.
            expect(patches).toHaveLength(1);
            expect(held['Parameters']).toEqual(afterFirst);
          } else if (sentWhole) {
            expect(outcome).toBe('refused');
            expect(patches).toHaveLength(1);
          } else {
            const respelled =
              Object.keys(declared).some((m) => !(m in live)) &&
              Object.keys(live).some((m) => !(m in declared));
            expect(patches.slice(1)).toEqual(respelled ? [whole(declared)] : []);
            expect(outcome).toBe(respelled && !refuses(declared) ? 'ok' : 'refused');
            if (outcome === 'ok') recovered += 1;
          }
        }
      ),
      { numRuns: 600, seed: 9131 }
    );
    expect(recovered).toBeGreaterThan(10);
  });
});
