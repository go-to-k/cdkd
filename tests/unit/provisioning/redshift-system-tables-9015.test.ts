/**
 * go-to-k/cdkd#9015: Cloud Control refuses to remove a Redshift Serverless namespace's
 * `SystemTableIntegration`, so the removal goes to Redshift Serverless as CloudFormation sends it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import {
  beginCommandInterruptScope,
  endCommandInterruptScope,
  isInterruptedWaitError,
} from '../../../src/provisioning/interrupt-watch.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { getLogger } from '../../../src/utils/logger.js';
import { stopSystemTablePublishing } from '../../../src/provisioning/cloud-control/redshift-system-tables.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';

const cc = vi.fn();
const native = vi.fn();
const dispose = vi.fn();
const regions = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: cc, config: { region: async () => region } },
    cloudFormation: {
      send: async () => ({
        Schema: JSON.stringify({
          properties: { Namespace: {} },
          readOnlyProperties: ['/properties/Namespace', '/properties/SystemTableIntegration/S3TableNamespace'],
          writeOnlyProperties: ['/properties/SystemTableIntegration/KmsKeyId'],
        }),
      }),
    },
  }),
}));
vi.mock('../../../src/utils/logger.js', async (original) => {
  const logger: Record<string, unknown> = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  logger['child'] = () => logger;
  return { ...(await original<typeof import('../../../src/utils/logger.js')>()), getLogger: () => logger };
});
vi.mock('@aws-sdk/client-redshift-serverless', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-redshift-serverless')>()),
  RedshiftServerlessClient: class {
    constructor(config: { region: string }) {
      regions(config.region);
    }
    send = native;
    destroy = dispose;
  },
}));

type Bag = Record<string, unknown>;
const TYPE = 'AWS::RedshiftServerless::Namespace';
const PROPERTY = 'SystemTableIntegration';
const base = { NamespaceName: 'ns', LogExports: ['userlog'] };
const previous = { ...base, [PROPERTY]: { SystemTables: ['sys_query_history'] } };

const yieldToEventLoop = setImmediate;
let region: string | undefined;
let regionDelay: number;
const stopPublishing = () =>
  stopSystemTablePublishing({
    logicalId: 'Ns',
    physicalId: 'ns',
    context: undefined,
    result: { physicalId: 'ns', wasReplaced: false },
    region: async () => {
      if (regionDelay > 0) await new Promise((r) => setTimeout(r, regionDelay));
      return region;
    },
    debug: () => undefined,
  });
let live: Bag;
/** The GetNamespace answers that still report the publishing. */
let lag: number;
/** What GetNamespace still reports after the status is AVAILABLE again. */
let publishing: Array<Bag | undefined>;
let provider: CloudControlProvider;
const calls = (name: string) =>
  native.mock.calls.map(([cmd]) => cmd).filter((cmd) => cmd.constructor.name === name);
const patches = () =>
  cc.mock.calls
    .map(([cmd]) => cmd)
    .filter((cmd) => cmd.constructor.name === 'UpdateResourceCommand')
    .map((cmd) => JSON.parse(cmd.input.PatchDocument) as Array<{ op: string; path: string }>);

async function update(desired: Bag, before: Bag = previous, context?: Record<string, unknown>) {
  let settled = false;
  const done = provider
    .update('Ns', 'ns', TYPE, desired, before, context as never)
    .then(
      (result) => ({ result, error: undefined }),
      (error: Error) => ({ result: undefined, error })
    )
    .finally(() => (settled = true));
  while (!settled) {
    await vi.advanceTimersByTimeAsync(1000);
    await new Promise((next) => yieldToEventLoop(next));
  }
  return done;
}

beforeEach(() => {
  vi.useFakeTimers();
  region = 'eu-west-1';
  lag = 1;
  publishing = [];
  live = {
    ...previous,
    [PROPERTY]: { SystemTables: ['sys_query_history'], Granularity: 'namespace', S3TableNamespace: 'x_sys' },
  };
  native.mockImplementation(async (cmd) => {
    if (cmd.constructor.name === 'UpdateNamespaceCommand' && cmd.input.s3TableAction === 'Enable') {
      const all = (cmd.input.s3TableNames as string[]).includes('all');
      const s3TableGranularity = cmd.input.s3TableGranularity;
      publishing.push({ s3TableGranularity, ...(all ? { enabledAll: true } : { s3Tables: cmd.input.s3TableNames }) });
      return { namespace: { status: 'MODIFYING' } };
    }
    if (cmd.constructor.name === 'UpdateNamespaceCommand') {
      const { [PROPERTY]: _gone, ...rest } = live;
      live = rest;
      return { namespace: { status: 'MODIFYING' } };
    }
    if (cmd.constructor.name !== 'GetNamespaceCommand') throw new Error(cmd.constructor.name);
    if (lag-- > 0) return { namespace: { status: 'MODIFYING' } };
    return { namespace: { status: 'AVAILABLE', s3TablePublishStatus: publishing.shift() } };
  });
  cc.mockImplementation(async (cmd) => {
    switch (cmd.constructor.name) {
      case 'GetResourceCommand':
        return { ResourceDescription: { Identifier: 'ns', Properties: JSON.stringify(live) } };
      case 'UpdateResourceCommand': {
        const patch = JSON.parse(cmd.input.PatchDocument) as Array<{ op: string; path: string }>;
        if (patch.some((op) => op.op === 'remove' && op.path.startsWith(`/${PROPERTY}`))) {
          throw new Error('readOnlyProperties [/properties/SystemTableIntegration/S3TableNamespace] cannot be updated');
        }
        if (live[PROPERTY] !== undefined && cmd.input.PatchDocument.includes('KmsKeyId')) {
          throw new Error("SystemTableIntegration KmsKeyId can't be changed after the S3 tables exist");
        }
        return { ProgressEvent: { OperationStatus: 'IN_PROGRESS', RequestToken: 't', Identifier: 'ns' } };
      }
      case 'GetResourceRequestStatusCommand':
        return { ProgressEvent: { OperationStatus: 'SUCCESS', RequestToken: 't', Identifier: 'ns' } };
      default:
        throw new Error(cmd.constructor.name);
    }
  });
  provider = new CloudControlProvider();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('Redshift Serverless SystemTableIntegration removal', () => {
  it('stops the publishing and sends Cloud Control nothing', async () => {
    const marked: string[] = [];
    const { result, error } = await update(base, previous, { markUnsettled: (key: string) => marked.push(key) });
    expect(error).toBeUndefined();
    // An update that wrote must not read as one that sent nothing.
    expect(result).not.toHaveProperty('sentNothing');
    expect(calls('UpdateNamespaceCommand').map((c) => c.input)).toEqual([
      { namespaceName: 'ns', logDestinationType: 's3table', s3TableAction: 'Disable' },
    ]);
    expect(calls('GetNamespaceCommand')).toHaveLength(2);
    expect(patches()).toEqual([]);
    expect(new Set(marked)).toEqual(new Set([PROPERTY]));
    expect(regions).toHaveBeenCalledWith('eu-west-1');
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('leaves the other changes of the update to Cloud Control', async () => {
    const marked: string[] = [];
    const { error } = await update({ ...base, LogExports: ['userlog', 'connectionlog'] }, previous, {
      markUnsettled: (key: string) => marked.push(key),
    });
    expect(error).toBeUndefined();
    expect(marked).toEqual(expect.arrayContaining(['LogExports', PROPERTY]));
    expect(calls('UpdateNamespaceCommand')).toHaveLength(1);
    expect(patches()).toHaveLength(1);
    expect(patches()[0]!.every((op) => op.path.startsWith('/LogExports'))).toBe(true);
  });

  it('makes no Redshift call for an update that keeps the integration', async () => {
    const { error } = await update({ ...previous, LogExports: ['connectionlog'] });
    expect(error).toBeUndefined();
    expect(native).not.toHaveBeenCalled();
  });

  it.each([[{ s3Tables: ['sys_query_history'] }], [{ enabledAll: true }]])(
    'keeps waiting while AWS still reports %j',
    async (status) => {
      lag = 0;
      publishing = [status, status];
      const { error } = await update(base);
      expect(error).toBeUndefined();
      expect(calls('GetNamespaceCommand')).toHaveLength(3);
    }
  );

  it.each([['before the call'], ['while waiting']])('sends nothing more once the deadline expires %s', async (when) => {
    lag = Infinity;
    let expired = false;
    const respond = native.getMockImplementation()!;
    let readsAfter = 0;
    native.mockImplementation(async (cmd) => {
      if (expired && cmd.constructor.name === 'GetNamespaceCommand') readsAfter++;
      return respond(cmd);
    });
    // The region is the last answer awaited before the call.
    regionDelay = when === 'before the call' ? 60_000 : 0;
    let settled = false;
    const done = withResourceDeadline(
      () => stopPublishing(),
      {
        logicalId: 'Ns',
        resourceType: TYPE,
        region: 'us-east-1',
        elapsedMs: 0,
        warnAfterMs: 20_000,
        timeoutMs: 30_000,
        onWarn: () => undefined,
        onTimeout: () => {
          expired = true;
          return new Error('deadline');
        },
        operation: 'UPDATE',
      } as never
    )
      .catch((error: Error) => error)
      .finally(() => (settled = true));
    while (!settled) {
      await vi.advanceTimersByTimeAsync(1000);
      await new Promise((next) => yieldToEventLoop(next));
    }
    expect(((await done) as Error).message).toBe('deadline');
    for (let i = 0; i < 400; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      await new Promise((next) => yieldToEventLoop(next));
    }
    expect(calls('UpdateNamespaceCommand')).toHaveLength(when === 'before the call' ? 0 : 1);
    expect(readsAfter).toBeLessThanOrEqual(1);
  });

  it('stops waiting on Ctrl-C', async () => {
    lag = Infinity;
    const other = () => undefined;
    process.on('SIGINT', other);
    beginCommandInterruptScope();
    try {
      const respond = native.getMockImplementation()!;
      native.mockImplementation(async (cmd) => {
        if (calls('GetNamespaceCommand').length === 3) process.emit('SIGINT');
        return respond(cmd);
      });
      const { error } = await update(base);
      expect(isInterruptedWaitError(error)).toBe(true);
      expect(calls('GetNamespaceCommand').length).toBeLessThan(6);
    } finally {
      endCommandInterruptScope();
      process.removeListener('SIGINT', other);
    }
  });

  it('masks what AWS answers and says which step failed', async () => {
    const respond = native.getMockImplementation()!;
    native.mockImplementation(async (cmd) => {
      if (cmd.constructor.name === 'UpdateNamespaceCommand') return respond(cmd);
      throw Object.assign(new Error('no s3cret here'), { name: 'ValidationException', $metadata: {} });
    });
    const { error } = await update(base, previous, {
      maskSecrets: (text: string) => text.replaceAll('s3cret', '***'),
    });
    expect(error?.message).toMatch(/was accepted, but reading the result failed: .*no \*\*\* here/);
  });

  it('fails, without a retry, when the publishing never stops', async () => {
    lag = Infinity;
    const { error } = await update(base);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(error?.message).toMatch(/stopping the publishing \(SystemTableIntegration\) was not confirmed by AWS/);
  });

  it('sends nothing without a region', async () => {
    region = undefined;
    const { error } = await update(base);
    expect(error?.message).toMatch(/no region for the Redshift Serverless call/);
    expect(native).not.toHaveBeenCalled();
  });

  it('names the permissions when AWS denies the call, and does not retry it', async () => {
    native.mockImplementation(async () => {
      throw Object.assign(new Error('User: arn:aws:iam::123456789012:user/me is not authorized'), {
        name: 'AccessDeniedException',
        $metadata: {},
      });
    });
    const { error } = await update(base);
    expect(error?.message).toMatch(/Allow redshift-serverless:UpdateNamespace/);
    expect(error?.message).not.toContain('user/me');
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it('removes what a failed earlier update may have left on', async () => {
    const { error } = await update({ ...base, LogExports: ['connectionlog'] }, base, {
      unsettledProperties: new Set([PROPERTY]),
    });
    expect(error).toBeUndefined();
    expect(calls('UpdateNamespaceCommand')).toHaveLength(1);
  });
});

describe('Redshift Serverless SystemTableIntegration KmsKeyId', () => {
  const integration = (tables: string[], key?: string): Bag => ({
    ...base,
    [PROPERTY]: { SystemTables: tables, ...(key !== undefined && { KmsKeyId: key }) },
  });
  const one = ['sys_query_history'];
  const two = [...one, 'sys_query_detail'];
  const sentKey = () => JSON.stringify(patches()).includes('KmsKeyId');

  const warnings = () => vi
      .mocked(getLogger().warn)
      .mock.calls.map(([text]) => String(text))
      // The fake Cloud Control applies nothing, which cdkd reports.
      .filter((text) => !text.includes('cc-silent-noop'));

  it('leaves an unchanged key out when another property changes', async () => {
    const before = integration(one, 'k1');
    const desired: Bag = { ...integration(one, 'k1'), LogExports: ['connectionlog'] };
    const { error } = await update(desired, before, { observedBeforeUpdate: { ...live } });
    expect(patches().flat().every((op) => op.path.startsWith('/LogExports'))).toBe(true);
    expect(error).toBeUndefined();
    expect(sentKey()).toBe(false);
    expect(native).not.toHaveBeenCalled();
    expect(before[PROPERTY]).toHaveProperty('KmsKeyId', 'k1');
    expect(desired[PROPERTY]).toHaveProperty('KmsKeyId', 'k1');
  });

  it('has Redshift create an added table with the key before Cloud Control sees it', async () => {
    const order: string[] = [];
    const [respondNative, respondCc] = [native.getMockImplementation()!, cc.getMockImplementation()!];
    native.mockImplementation(async (cmd) => (order.push(cmd.constructor.name), respondNative(cmd)));
    cc.mockImplementation(async (cmd) => (order.push(cmd.constructor.name), respondCc(cmd)));
    const marked: string[] = [];
    const { error } = await update(integration(two, 'k1'), integration(one, 'k1'), {
      markUnsettled: (key: string) => marked.push(key),
    });
    expect(error).toBeUndefined();
    expect(calls('UpdateNamespaceCommand').map((c) => c.input)).toEqual([
      {
        namespaceName: 'ns',
        logDestinationType: 's3table',
        s3TableAction: 'Enable',
        s3TableNames: two,
        s3TableGranularity: 'namespace',
        s3TableKmsKeyId: 'k1',
      },
    ]);
    expect(order.lastIndexOf('GetNamespaceCommand')).toBeLessThan(order.indexOf('UpdateResourceCommand'));
    expect(marked).toContain(PROPERTY);
    expect(patches()).toHaveLength(1);
    expect(sentKey()).toBe(false);
  });

  it.each([
    ['a status still from before the call', two, [{ s3TableGranularity: 'namespace', s3Tables: one }], 2],
    ['a list that only grew', ['ALL'], [{ s3TableGranularity: 'namespace', s3Tables: two }], 2],
    ['another scope', two, [{ s3TableGranularity: 'account', s3Tables: two }], 2],
    ['every table', ['all'], [], 1],
  ])('waits past %s', async (_name, tables, stale, reads) => {
    lag = 3;
    publishing = [...stale];
    const respondCc = cc.getMockImplementation()!;
    let readsBefore = 0;
    cc.mockImplementation(async (cmd) => {
      if (cmd.constructor.name === 'UpdateResourceCommand') readsBefore = calls('GetNamespaceCommand').length;
      return respondCc(cmd);
    });
    if (tables[0] === 'ALL') publishing.push({ s3TableGranularity: 'namespace', enabledAll: true });
    const { error } = await update(integration(tables, 'k1'), integration(one, 'k1'));
    expect(error).toBeUndefined();
    expect(readsBefore).toBe(3 + reads);
  });

  it('enables the declared scope when only the granularity changes', async () => {
    const scoped = (granularity?: string): Bag => ({
      ...base,
      [PROPERTY]: { SystemTables: one, KmsKeyId: 'k1', ...(granularity && { Granularity: granularity }) },
    });
    expect((await update(scoped('account'), scoped())).error).toBeUndefined();
    expect(calls('UpdateNamespaceCommand').map((c) => c.input.s3TableGranularity)).toEqual(['account']);
    native.mockClear();
    expect((await update({ ...scoped('namespace'), LogExports: [] }, scoped())).error).toBeUndefined();
    expect(native).not.toHaveBeenCalled();
  });

  it('leaves an empty list to Cloud Control', async () => {
    await update(integration([], 'k1'), integration(one, 'k1'));
    expect(native).not.toHaveBeenCalled();
  });

  it('changes nothing when Redshift refuses the key', async () => {
    native.mockImplementation(async () => {
      throw Object.assign(new Error('key not accessible'), { name: 'ValidationException', $metadata: {} });
    });
    const { error } = await update(integration(two, 'k1'), integration(one, 'k1'));
    expect(error?.message).toMatch(/publishing the system tables with KmsKeyId .* failed: .*key not accessible/);
    expect(patches()).toEqual([]);
  });

  it('makes no Redshift call when tables change without a key', async () => {
    const { error } = await update(integration(two), integration(one));
    expect(error).toBeUndefined();
    expect(native).not.toHaveBeenCalled();
  });

  it.each([
    ['unchanged', new Set(['LogExports']), false],
    ['changed', new Set(['LogExports', PROPERTY]), true],
    ['of unknown state', undefined, true],
  ])('leaves out a key from a secret reference that is %s', async (_name, changedProperties, warned) => {
    const reference = '{{resolve:secretsmanager:s:SecretString:arn}}';
    const { error } = await update(
      { ...integration(one, 'k1'), LogExports: ['connectionlog'] },
      integration(one, reference),
      { maskSecrets: (text: string) => text.replaceAll('k1', '***'), changedProperties }
    );
    expect(error).toBeUndefined();
    expect(sentKey()).toBe(false);
    expect(warnings().some((text) => /could not confirm the key/.test(text))).toBe(warned);
  });

  it.each([
    ['unknown', undefined, true],
    ['the same', { [PROPERTY]: { SystemTables: one, KmsKeyId: 'k1' } }, false],
  ])('against a live read, with the recorded key %s, leaves it out', async (_name, recorded, warned) => {
    const { error } = await update({ ...integration(one, 'k1'), LogExports: ['connectionlog'] }, live, {
      unsettledProperties: new Set([PROPERTY]),
      unsettledRecordedValues: recorded,
    });
    expect(error).toBeUndefined();
    expect(sentKey()).toBe(false);
    expect(warnings().some((text) => /could not confirm the key/.test(text))).toBe(warned);
  });

  it.each([
    ['changed', integration(one, 'k1'), undefined],
    ['added', integration(one), undefined],
    ['changed since a failed update', undefined, { [PROPERTY]: { SystemTables: one, KmsKeyId: 'k1' } }],
  ])('sends a key that is %s, so AWS refuses it', async (_name, before, recorded) => {
    const { error } = await update(integration(one, 'k2'), before ?? live, { unsettledRecordedValues: recorded });
    expect(error?.message).toMatch(/KmsKeyId can't be changed/);
  });

  it.each([
    ['the record', integration(one, 'k1'), undefined],
    ['a live read', undefined, { [PROPERTY]: { SystemTables: one, KmsKeyId: 'k1' } }],
  ])('refuses to remove the key against %s, before any call', async (_name, before, recorded) => {
    const { error } = await update(integration(one), before ?? live, { unsettledRecordedValues: recorded });
    expect(error?.message).toMatch(/KmsKeyId cannot be removed/);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(patches()).toEqual([]);
  });

  it.each([
    ['restored', 'k1'],
    ['left undeclared', undefined],
  ])('reverts a key change AWS refused, with the old key %s', async (_name, old) => {
    const attempted = { ...integration(one, 'k2'), LogExports: ['connectionlog'] };
    const { error } = await update(integration(one, old), attempted, { previousIsAttempted: true });
    expect(error).toBeUndefined();
    expect(sentKey()).toBe(false);
    expect(warnings()).toHaveLength(1);
  });

  it.each([[true], [false]])('warns that a key no record holds may be in use: unsettled %s', async (unsettled) => {
    const { error } = await update({ ...integration(one), LogExports: ['connectionlog'] }, live, {
      unsettledProperties: new Set(unsettled ? [PROPERTY] : []),
    });
    expect(error).toBeUndefined();
    expect(warnings().some((text) => /could not confirm the key/.test(text))).toBe(unsettled);
  });

  it('reverts without a warning when the attempt sent the same key', async () => {
    const attempted = { ...integration(one, 'k1'), LogExports: ['connectionlog'] };
    const { error } = await update(integration(one, 'k1'), attempted, { previousIsAttempted: true });
    expect(error).toBeUndefined();
    expect(warnings()).toEqual([]);
  });

  it('a replay of recorded state warns instead of refusing the removal', async () => {
    const { error } = await update(integration(two), integration(one, 'k1'), { replayingState: true });
    expect(error).toBeUndefined();
    expect(native).not.toHaveBeenCalled();
    expect(warnings()[0]).toMatch(/KmsKeyId cannot be removed/);
  });

  it('sends the key with an integration that is turned on', async () => {
    live = { ...base };
    const { error } = await update(integration(one, 'k1'), base);
    expect(error).toBeUndefined();
    expect(sentKey()).toBe(true);
  });
});
