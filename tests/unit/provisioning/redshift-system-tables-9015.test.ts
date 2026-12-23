/**
 * go-to-k/cdkd#9015: Cloud Control refuses to remove a Redshift Serverless namespace's
 * `SystemTableIntegration`, so the removal goes to Redshift Serverless as CloudFormation sends it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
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
    return { namespace: { status: 'AVAILABLE' } };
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
    const { error } = await update(base, previous, { markUnsettled: (key: string) => marked.push(key) });
    expect(error).toBeUndefined();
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
    const { error } = await update({ ...base, LogExports: ['userlog', 'connectionlog'] });
    expect(error).toBeUndefined();
    expect(calls('UpdateNamespaceCommand')).toHaveLength(1);
    expect(patches()).toHaveLength(1);
    expect(patches()[0]!.every((op) => op.path.startsWith('/LogExports'))).toBe(true);
  });

  it('makes no Redshift call for an update that keeps the integration', async () => {
    const { error } = await update({ ...previous, LogExports: ['connectionlog'] });
    expect(error).toBeUndefined();
    expect(native).not.toHaveBeenCalled();
  });

  it('fails when the publishing never stops', async () => {
    lag = Infinity;
    const { error } = await update(base);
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
