import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockCloudControlConfigRegion = vi.fn();
const mockCloudFormationSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: mockCloudControlConfigRegion },
    },
    // DescribeType for write-only property resolution on the update path.
    cloudFormation: { send: mockCloudFormationSend },
    dynamoDB: { send: vi.fn() },
    apiGateway: { send: vi.fn() },
    cloudFront: { send: vi.fn() },
    lambda: { send: vi.fn() },
    eventBridge: { send: vi.fn() },
  }),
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
    return {
      child: () => child,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import {
  beginCommandInterruptScope,
  endCommandInterruptScope,
} from '../../../src/provisioning/interrupt-watch.js';
import { ccModelReadRetryDelays } from '../../../src/provisioning/cloud-control/read.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';

/**
 * Generic sparse-ResourceModel GetResource read-back (issue #1105).
 *
 * When a CC-routed type's CREATE / UPDATE ProgressEvent.ResourceModel is
 * sparse (empty, or nothing beyond an echo of the identifier), one
 * best-effort GetResource read-back merges the AWS-current model into the
 * attributes BEFORE the per-type enrichResourceAttributes switch — so every
 * current and future sparse-model type is correct by default instead of
 * requiring a hand-written per-type case.
 */

/** Wires the CC mock for a successful async CREATE. */
function wireCreateSuccess(options: {
  identifier: string;
  resourceModel?: string;
  getResourceModel?: Record<string, unknown> | Error;
}): void {
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    if (name === 'CreateResourceCommand') {
      return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-create' } });
    }
    if (name === 'GetResourceRequestStatusCommand') {
      return Promise.resolve({
        ProgressEvent: {
          OperationStatus: 'SUCCESS',
          Identifier: options.identifier,
          ...(options.resourceModel !== undefined ? { ResourceModel: options.resourceModel } : {}),
        },
      });
    }
    if (name === 'GetResourceCommand') {
      if (options.getResourceModel instanceof Error) {
        return Promise.reject(options.getResourceModel);
      }
      return Promise.resolve({
        ResourceDescription: {
          Identifier: options.identifier,
          Properties: JSON.stringify(options.getResourceModel ?? {}),
        },
      });
    }
    return Promise.resolve({});
  });
}

/** Wires the CC mock for a successful async UPDATE. */
function wireUpdateSuccess(options: {
  identifier: string;
  resourceModel?: string;
  getResourceModel?: Record<string, unknown> | Error;
}): void {
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    if (name === 'UpdateResourceCommand') {
      return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-update' } });
    }
    if (name === 'GetResourceRequestStatusCommand') {
      return Promise.resolve({
        ProgressEvent: {
          OperationStatus: 'SUCCESS',
          Identifier: options.identifier,
          ...(options.resourceModel !== undefined ? { ResourceModel: options.resourceModel } : {}),
        },
      });
    }
    if (name === 'GetResourceCommand') {
      if (options.getResourceModel instanceof Error) {
        return Promise.reject(options.getResourceModel);
      }
      return Promise.resolve({
        ResourceDescription: {
          Identifier: options.identifier,
          Properties: JSON.stringify(options.getResourceModel ?? {}),
        },
      });
    }
    return Promise.resolve({});
  });
}

const getResourceCallCount = (): number =>
  mockCloudControlSend.mock.calls.filter((c) => c[0]?.constructor?.name === 'GetResourceCommand')
    .length;

describe('CloudControlProvider generic sparse-model read-back (issue #1105)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    // Reset, not just clear: a schema one case sets must not narrow the next
    // case's attributes (issue #2925). With no schema the narrowing records
    // the model unnarrowed, which is what these cases are about.
    mockCloudFormationSend.mockReset();
    clearWriteOnlyPropertiesCache();
    clearReadOnlyPropertiesCache();
    ccModelReadRetryDelays.sleep = () => Promise.resolve();
    provider = new CloudControlProvider();
  });

  afterEach(() => {
    delete ccModelReadRetryDelays.sleep;
  });

  it.each(['create', 'update'] as const)(
    'reads again when the read-back after a %s is throttled (#9527)',
    async (operation) => {
      const wire = operation === 'create' ? wireCreateSuccess : wireUpdateSuccess;
      wire({ identifier: 'my-thing', getResourceModel: { Name: 'my-thing', Status: 'READY' } });
      const answer = mockCloudControlSend.getMockImplementation()!;
      mockCloudFormationSend.mockResolvedValue({
        Schema: JSON.stringify({ readOnlyProperties: ['/properties/Status'] }),
      });
      let throttles = operation === 'create' ? 2 : 0;
      let updated = false;
      mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'UpdateResourceCommand') {
          updated = true;
          throttles = 2;
        }
        if (
          cmd.constructor.name === 'GetResourceCommand' &&
          (operation === 'create' || updated) &&
          throttles-- > 0
        ) {
          return Promise.reject(
            Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })
          );
        }
        return answer(cmd);
      });

      const result =
        operation === 'create'
          ? await provider.create('MyThing', 'AWS::Fake::Thing', { Name: 'my-thing' })
          : await provider.update('MyThing', 'my-thing', 'AWS::Fake::Thing', { Name: 'my-thing', Description: 'new' }, { Name: 'my-thing', Description: 'old' });

      expect(result.attributes?.['Status']).toBe('READY');
    }
  );

  it.each(['create', 'update'] as const)(
    'an interrupt while the read-back after a %s waits on a throttle keeps the result of the write',
    async (operation) => {
      const wire = operation === 'create' ? wireCreateSuccess : wireUpdateSuccess;
      wire({ identifier: 'my-thing', getResourceModel: { Name: 'my-thing' } });
      mockCloudFormationSend.mockResolvedValue({
        Schema: JSON.stringify({ readOnlyProperties: ['/properties/Status'] }),
      });
      const answer = mockCloudControlSend.getMockImplementation()!;
      let written = operation === 'create';
      mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'UpdateResourceCommand') written = true;
        if (cmd.constructor.name === 'GetResourceCommand' && written) {
          return Promise.reject(
            Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })
          );
        }
        return answer(cmd);
      });
      const other = (): void => {};
      process.on('SIGINT', other);
      beginCommandInterruptScope();
      onTestFinished(() => {
        process.removeListener('SIGINT', other);
        endCommandInterruptScope();
      });
      ccModelReadRetryDelays.sleep = () => {
        process.emit('SIGINT');
        return Promise.resolve();
      };

      const result =
        operation === 'create'
          ? await provider.create('MyThing', 'AWS::Fake::Thing', { Name: 'my-thing' })
          : await provider.update('MyThing', 'my-thing', 'AWS::Fake::Thing', { Name: 'my-thing', Description: 'new' }, { Name: 'my-thing', Description: 'old' });

      expect(result.physicalId).toBe('my-thing');
      // The update reads once before it writes.
      expect(getResourceCallCount()).toBe(operation === 'create' ? 1 : 2);
    }
  );

  it('does not retry a throttled read-back when the resource deadline is near', async () => {
    wireCreateSuccess({
      identifier: 'my-thing',
      getResourceModel: Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }),
    });

    const sleep = vi.fn(() => Promise.resolve());
    ccModelReadRetryDelays.sleep = sleep;

    const result = await withResourceDeadline(
      () => provider.create('MyThing', 'AWS::Fake::Thing', { Name: 'my-thing' }),
      {
        warnAfterMs: 9_000,
        timeoutMs: 10_000,
        onWarn: () => {},
        onTimeout: () => new Error('timed out'),
      }
    );

    expect(result.physicalId).toBe('my-thing');
    expect(getResourceCallCount()).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('gives up a retried read that stalls before the resource deadline', async () => {
    // A real 60 s deadline; only the read's own cut-off fires, at once.
    const cutOff = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 0);
      return controller.signal;
    });
    onTestFinished(() => cutOff.mockRestore());
    let reads = 0;
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }, options?: { abortSignal?: AbortSignal }) => {
      switch (cmd.constructor.name) {
        case 'CreateResourceCommand':
          return Promise.resolve({ ProgressEvent: { RequestToken: 'token' } });
        case 'GetResourceRequestStatusCommand':
          return Promise.resolve({
            ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'my-thing', RequestToken: 'token' },
          });
        default:
          if (++reads === 1) {
            return Promise.reject(Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }));
          }
          return new Promise((_resolve, reject) => {
            options?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')));
          });
      }
    });

    const result = await withResourceDeadline(
      () => provider.create('MyThing', 'AWS::Fake::Thing', { Name: 'my-thing' }),
      {
        warnAfterMs: 50_000,
        timeoutMs: 60_000,
        onWarn: () => {},
        onTimeout: () => new Error('timed out'),
      }
    );

    expect(result.physicalId).toBe('my-thing');
    expect(reads).toBe(2);
    expect(cutOff).toHaveBeenCalledTimes(1);
    expect(cutOff.mock.calls[0]![0]).toBeGreaterThan(0);
    expect(cutOff.mock.calls[0]![0]).toBeLessThan(60_000);
  });

  it('does not read again when the backoff itself used up the reserve', async () => {
    wireCreateSuccess({
      identifier: 'my-thing',
      getResourceModel: Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }),
    });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    onTestFinished(() => clock.mockRestore());
    // The wait starts with more than the reserve left and ends with less.
    ccModelReadRetryDelays.sleep = () => {
      clock.mockReturnValue(now + 12_000);
      return Promise.resolve();
    };

    const result = await withResourceDeadline(
      () => provider.create('MyThing', 'AWS::Fake::Thing', { Name: 'my-thing' }),
      {
        warnAfterMs: 19_000,
        timeoutMs: 20_000,
        onWarn: () => {},
        onTimeout: () => new Error('timed out'),
      }
    );

    expect(result.physicalId).toBe('my-thing');
    expect(getResourceCallCount()).toBe(1);
  });

  it('issues one GetResource read-back and merges the model when the CREATE ResourceModel is absent', async () => {
    wireCreateSuccess({
      identifier: 'my-thing',
      // No ResourceModel on the SUCCESS event at all.
      getResourceModel: {
        Arn: 'arn:aws:fake:us-east-1:123456789012:thing/my-thing',
        Name: 'my-thing',
      },
    });

    const result = await provider.create('MyThing', 'AWS::Fake::Thing', { Name: 'my-thing' });

    expect(result.physicalId).toBe('my-thing');
    expect(result.attributes?.['Arn']).toBe('arn:aws:fake:us-east-1:123456789012:thing/my-thing');
    expect(getResourceCallCount()).toBe(1);
  });

  it('treats a model carrying only identifier echoes as sparse and reads back', async () => {
    wireCreateSuccess({
      identifier: 'sel-uuid|plan-uuid',
      // Echoes of the compound identifier and its segments only — no real
      // information beyond the physicalId.
      resourceModel: JSON.stringify({
        Id: 'sel-uuid|plan-uuid',
        SelectionId: 'sel-uuid',
        PlanId: 'plan-uuid',
      }),
      getResourceModel: {
        Id: 'sel-uuid|plan-uuid',
        Arn: 'arn:aws:fake:us-east-1:123456789012:selection/sel-uuid',
      },
    });

    const result = await provider.create('MySel', 'AWS::Fake::Selection', {});

    expect(result.attributes?.['Arn']).toBe(
      'arn:aws:fake:us-east-1:123456789012:selection/sel-uuid'
    );
    // The identifier echoes from the ProgressEvent model are preserved.
    expect(result.attributes?.['SelectionId']).toBe('sel-uuid');
    expect(getResourceCallCount()).toBe(1);
  });

  it('does NOT read back when the CREATE ResourceModel carries real attributes (ApiGatewayV2 Api shape)', async () => {
    wireCreateSuccess({
      identifier: 'abc123',
      // ApiEndpoint is real information beyond the identifier echo — the
      // model is not sparse, so no extra GetResource call is spent.
      resourceModel: JSON.stringify({
        ApiId: 'abc123',
        ApiEndpoint: 'https://abc123.execute-api.us-east-1.amazonaws.com',
      }),
    });

    const result = await provider.create('MyApi', 'AWS::ApiGatewayV2::Api', { Name: 'my-api' });

    expect(result.attributes?.['ApiEndpoint']).toBe(
      'https://abc123.execute-api.us-east-1.amazonaws.com'
    );
    expect(getResourceCallCount()).toBe(0);
  });

  it('create still succeeds with unmerged attributes when the read-back throws', async () => {
    wireCreateSuccess({
      identifier: 'my-thing',
      resourceModel: JSON.stringify({}),
      getResourceModel: Object.assign(new Error('Rate exceeded'), {
        name: 'ThrottlingException',
      }),
    });

    const result = await provider.create('MyThing', 'AWS::Fake::Thing', { Name: 'my-thing' });

    expect(result.physicalId).toBe('my-thing');
    expect(result.attributes).toEqual({});
    // The read-back WAS attempted, a throttle four more times, and failed silently.
    expect(getResourceCallCount()).toBe(5);
  });

  it('refreshes attributes on a sparse UPDATE via the read-back', async () => {
    wireUpdateSuccess({
      identifier: 'my-thing',
      // UPDATE ProgressEvent omits everything the CREATE model had.
      getResourceModel: {
        Arn: 'arn:aws:fake:us-east-1:123456789012:thing/my-thing',
        Status: 'UPDATED',
      },
    });
    // No write-only properties; `Arn` / `Status` are read-only attributes, so
    // the deploy-side narrowing (issue #2925) keeps them.
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({ readOnlyProperties: ['/properties/Arn', '/properties/Status'] }),
    });

    const result = await provider.update(
      'MyThing',
      'my-thing',
      'AWS::Fake::Thing',
      { Name: 'my-thing', Description: 'new' },
      { Name: 'my-thing', Description: 'old' }
    );

    expect(result.attributes?.['Arn']).toBe('arn:aws:fake:us-east-1:123456789012:thing/my-thing');
    expect(result.attributes?.['Status']).toBe('UPDATED');
    // The pre-send read (go-to-k/cdkd#8078), then the sparse read-back.
    expect(getResourceCallCount()).toBe(2);
  });

  it('composes with the per-type enrichment gating: one GetResource total for a Pipes create', async () => {
    wireCreateSuccess({
      identifier: 'my-pipe',
      resourceModel: JSON.stringify({ Name: 'my-pipe' }),
      getResourceModel: {
        Name: 'my-pipe',
        Arn: 'arn:aws:pipes:us-east-1:123456789012:pipe/my-pipe',
        CurrentState: 'RUNNING',
      },
    });

    const result = await provider.create('MyPipe', 'AWS::Pipes::Pipe', { Name: 'my-pipe' });

    expect(result.attributes?.['Arn']).toBe('arn:aws:pipes:us-east-1:123456789012:pipe/my-pipe');
    expect(result.attributes?.['CurrentState']).toBe('RUNNING');
    // The generic pass filled Arn, so the per-type Pipes case's
    // `if (!enriched['Arn'])` gate skips its own read-back — exactly one
    // GetResource call in total.
    expect(getResourceCallCount()).toBe(1);
  });

  it('per-type enrichment still applies after the generic pass (S3 Bucket Arn fallback)', async () => {
    // The S3 Arn fallback derives its partition from the CC client's region
    // (issue #1794).
    mockCloudControlConfigRegion.mockResolvedValueOnce('us-east-1');
    wireCreateSuccess({
      identifier: 'my-bucket',
      resourceModel: JSON.stringify({}),
      // Read-back returns a model without Arn — the per-type S3 case then
      // computes it from the physicalId.
      getResourceModel: { BucketName: 'my-bucket', DomainName: 'my-bucket.s3.amazonaws.com' },
    });

    const result = await provider.create('MyBucket', 'AWS::S3::Bucket', {});

    expect(result.attributes?.['DomainName']).toBe('my-bucket.s3.amazonaws.com');
    expect(result.attributes?.['Arn']).toBe('arn:aws:s3:::my-bucket');
  });

  it('does NOT read back when the model carries a non-string value (real information)', async () => {
    wireCreateSuccess({
      identifier: 'my-thing',
      resourceModel: JSON.stringify({ Name: 'my-thing', Config: { Nested: true } }),
    });

    const result = await provider.create('MyThing', 'AWS::Fake::Thing', { Name: 'my-thing' });

    expect(result.attributes?.['Config']).toEqual({ Nested: true });
    expect(getResourceCallCount()).toBe(0);
  });
});
