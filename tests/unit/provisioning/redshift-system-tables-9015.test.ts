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
    expect(marked).toEqual([PROPERTY]);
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
    expect(error?.message).toMatch(/reading whether the publishing stopped failed: .*no \*\*\* here/);
  });

  it('fails, without a retry, when the publishing never stops', async () => {
    lag = Infinity;
    const { error } = await update(base);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(error?.message).toMatch(/SystemTableIntegration was removed, but Redshift Serverless did not confirm it/);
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

  it.each([
    ['another property changes', { ...integration(one, 'k1'), LogExports: ['connectionlog'] }],
    ['the published tables change', integration(two, 'k1')],
  ])('leaves an unchanged key out when %s', async (_name, desired) => {
    const before = integration(one, 'k1');
    const { error } = await update(desired, before);
    expect(error).toBeUndefined();
    expect(patches()).toHaveLength(1);
    expect(sentKey()).toBe(false);
    expect(before[PROPERTY]).toHaveProperty('KmsKeyId', 'k1');
    expect(desired[PROPERTY]).toHaveProperty('KmsKeyId', 'k1');
  });

  it.each([
    ['unknown', undefined],
    ['the same', { [PROPERTY]: { SystemTables: two, KmsKeyId: 'k1' } }],
  ])('leaves it out against a live read when the recorded key is %s', async (_name, recorded) => {
    const { error } = await update(integration(two, 'k1'), live, { unsettledRecordedValues: recorded });
    expect(error).toBeUndefined();
    expect(patches()).toHaveLength(1);
    expect(sentKey()).toBe(false);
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
  });

  it('sends the key with an integration that is turned on', async () => {
    live = { ...base };
    const { error } = await update(integration(one, 'k1'), base);
    expect(error).toBeUndefined();
    expect(sentKey()).toBe(true);
  });
});
