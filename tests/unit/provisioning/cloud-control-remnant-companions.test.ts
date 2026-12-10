import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * go-to-k/cdkd#7997: a canary CREATE that fails on the new role's
 * propagation race has already had its code layer published by Synthetics,
 * and deleting the ERROR remnant does not delete it. The remnant cleanup
 * reads the remnant's Id BEFORE the delete and removes
 * `cwsyn-<name>-<Id>` (function and every layer version) after it.
 */

const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockLambdaSend = vi.hoisted(() => vi.fn());
const lambdaRegion = vi.hoisted(() => ({ value: 'us-east-1' }));
const warnSpy = vi.hoisted(() => vi.fn());
const debugSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    lambda: {
      send: mockLambdaSend,
      config: { region: () => Promise.resolve(lambdaRegion.value) },
    },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: debugSpy,
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({ child: () => child, debug: debugSpy, info: vi.fn(), warn: warnSpy, error: vi.fn() }),
  };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { REMNANT_COMPANION_READERS } from '../../../src/provisioning/cloud-control/remnant-companions.js';

const CANARY = 'AWS::Synthetics::Canary';
const REMNANT = 'my-canary';
const CANARY_ID = '5506ca76-8375-498d-8f0f-9600d2a5a45d';
const COMPANION = `cwsyn-${REMNANT}-${CANARY_ID}`;

const calls: string[] = [];

function lambdaCalls(): Array<{ name: string; input: Record<string, unknown> }> {
  return mockLambdaSend.mock.calls.map((c) => ({
    name: (c[0] as { constructor: { name: string } }).constructor.name,
    input: (c[0] as { input: Record<string, unknown> }).input,
  }));
}

function warnings(): string[] {
  return warnSpy.mock.calls.map((c) => String(c[0]));
}

function failedCreate(resourceType: string, model: Record<string, unknown> | Error) {
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    calls.push(name);
    if (name === 'CreateResourceCommand') {
      return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-1' } });
    }
    if (name === 'GetResourceRequestStatusCommand') {
      return Promise.resolve({
        ProgressEvent: {
          OperationStatus: 'FAILED',
          StatusMessage: 'The role defined for the function cannot be assumed by Lambda.',
          ErrorCode: 'GeneralServiceException',
          TypeName: resourceType,
          Identifier: REMNANT,
        },
      });
    }
    if (name === 'GetResourceCommand') {
      if (model instanceof Error) return Promise.reject(model);
      return Promise.resolve({
        ResourceDescription: { Identifier: REMNANT, Properties: JSON.stringify(model) },
      });
    }
    return Promise.resolve({});
  });
}

describe('failed-CREATE remnant cleanup removes what the service created for it (#7997)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    calls.length = 0;
    lambdaRegion.value = 'us-east-1';
    mockLambdaSend.mockReset();
    mockLambdaSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'ListLayerVersionsCommand') {
        return Promise.resolve({ LayerVersions: [{ Version: 1 }, { Version: 2 }] });
      }
      return Promise.resolve({});
    });
    provider = new CloudControlProvider();
  });

  async function runCreate(resourceType = CANARY): Promise<unknown> {
    return provider.create('MyCanary', resourceType, { Name: REMNANT }).then(
      () => undefined,
      (err: unknown) => err
    );
  }

  it('reads the Id before the remnant delete and deletes the function and every layer version after it', async () => {
    failedCreate(CANARY, { Name: REMNANT, Id: CANARY_ID });
    const deleteSpy = vi.spyOn(provider, 'delete').mockImplementation(async () => {
      calls.push('remnant-delete');
      expect(mockLambdaSend).not.toHaveBeenCalled();
      return undefined;
    });

    expect(await runCreate()).toBeInstanceOf(Error);

    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(calls.indexOf('GetResourceCommand')).toBeGreaterThan(-1);
    expect(calls.indexOf('GetResourceCommand')).toBeLessThan(calls.indexOf('remnant-delete'));
    expect(lambdaCalls()).toEqual([
      { name: 'DeleteFunctionCommand', input: { FunctionName: COMPANION } },
      { name: 'ListLayerVersionsCommand', input: { LayerName: COMPANION, Marker: undefined } },
      { name: 'DeleteLayerVersionCommand', input: { LayerName: COMPANION, VersionNumber: 1 } },
      { name: 'DeleteLayerVersionCommand', input: { LayerName: COMPANION, VersionNumber: 2 } },
    ]);
    expect(warnings()).toEqual([]);
  });

  it('treats a function that was never created as already removed', async () => {
    failedCreate(CANARY, { Name: REMNANT, Id: CANARY_ID });
    vi.spyOn(provider, 'delete').mockResolvedValue(undefined);
    mockLambdaSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'DeleteFunctionCommand') {
        return Promise.reject(Object.assign(new Error('Function not found'), { name: 'ResourceNotFoundException' }));
      }
      if (name === 'ListLayerVersionsCommand') return Promise.resolve({ LayerVersions: [{ Version: 1 }] });
      return Promise.resolve({});
    });

    await runCreate();

    expect(lambdaCalls().map((c) => c.name)).toContain('DeleteLayerVersionCommand');
    expect(warnings()).toEqual([]);
  });

  it('leaves the companions alone while the remnant delete is skipped (the remnant still uses them)', async () => {
    failedCreate(CANARY, { Name: REMNANT, Id: CANARY_ID });
    vi.spyOn(provider, 'delete').mockResolvedValue({ outcome: 'skipped', reason: 'not addressed' });

    await runCreate();

    expect(mockLambdaSend).not.toHaveBeenCalled();
  });

  it('refuses a Lambda client in another region and names what to remove by hand', async () => {
    failedCreate(CANARY, { Name: REMNANT, Id: CANARY_ID });
    vi.spyOn(provider, 'delete').mockResolvedValue(undefined);
    lambdaRegion.value = 'us-west-2';

    await runCreate();

    expect(mockLambdaSend).not.toHaveBeenCalled();
    expect(warnings().some((w) => w.includes(COMPANION) && w.includes('us-west-2'))).toBe(true);
  });

  it('still deletes the remnant and surfaces the create error when the read fails', async () => {
    failedCreate(CANARY, new Error('throttled'));
    const deleteSpy = vi.spyOn(provider, 'delete').mockResolvedValue(undefined);

    expect(await runCreate()).toBeInstanceOf(Error);

    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(mockLambdaSend).not.toHaveBeenCalled();
    expect(warnings().some((w) => w.includes('may be left behind') && w.includes('throttled'))).toBe(true);
  });

  it('never addresses a name it could not tie to the remnant (no Id, or not a canary Id)', async () => {
    for (const model of [{ Name: REMNANT }, { Name: REMNANT, Id: '../x' }]) {
      mockLambdaSend.mockClear();
      failedCreate(CANARY, model);
      vi.spyOn(provider, 'delete').mockResolvedValue(undefined);
      await runCreate();
      expect(mockLambdaSend).not.toHaveBeenCalled();
    }
  });

  it('sweeps after the "already gone" arm too (the remnant vanished before its delete landed)', async () => {
    failedCreate(CANARY, { Name: REMNANT, Id: CANARY_ID });
    vi.spyOn(provider, 'delete').mockRejectedValue(new Error('No canary found for name: my-canary'));

    expect(await runCreate()).toBeInstanceOf(Error);

    expect(lambdaCalls().map((c) => c.name)).toEqual([
      'DeleteFunctionCommand',
      'ListLayerVersionsCommand',
      'DeleteLayerVersionCommand',
      'DeleteLayerVersionCommand',
    ]);
  });

  it('collects every layer page before deleting any version', async () => {
    failedCreate(CANARY, { Name: REMNANT, Id: CANARY_ID });
    vi.spyOn(provider, 'delete').mockResolvedValue(undefined);
    mockLambdaSend.mockImplementation((cmd: { constructor: { name: string }; input: { Marker?: string } }) => {
      if (cmd.constructor.name === 'ListLayerVersionsCommand') {
        return Promise.resolve(
          cmd.input.Marker === undefined
            ? { LayerVersions: [{ Version: 3 }], NextMarker: 'm1' }
            : { LayerVersions: [{ Version: 1 }] }
        );
      }
      return Promise.resolve({});
    });

    await runCreate();

    expect(lambdaCalls().map((c) => `${c.name}:${String(c.input.VersionNumber ?? c.input.Marker ?? '')}`)).toEqual([
      'DeleteFunctionCommand:',
      'ListLayerVersionsCommand:',
      'ListLayerVersionsCommand:m1',
      'DeleteLayerVersionCommand:3',
      'DeleteLayerVersionCommand:1',
    ]);
  });

  it('never guesses a name past the 64-character function limit, and names the Id to look for', async () => {
    const longName = 'a-canary-name-of-22chr';
    mockCloudControlSend.mockReset();
    failedCreate(CANARY, { Name: longName, Id: CANARY_ID });
    vi.spyOn(provider, 'delete').mockResolvedValue(undefined);
    mockCloudControlSend.mockImplementation(((orig) => (cmd: { constructor: { name: string } }) => {
      const r = orig(cmd);
      if (cmd.constructor.name === 'GetResourceRequestStatusCommand') {
        return r.then((v: { ProgressEvent: Record<string, unknown> }) => ({
          ProgressEvent: { ...v.ProgressEvent, Identifier: longName },
        }));
      }
      return r;
    })(mockCloudControlSend.getMockImplementation()!));

    await provider.create('MyCanary', CANARY, { Name: longName }).catch(() => undefined);

    expect(`cwsyn-${longName}-${CANARY_ID}`.length).toBe(65);
    expect(mockLambdaSend).not.toHaveBeenCalled();
    expect(warnings().some((w) => w.includes('may be left behind') && w.includes(CANARY_ID))).toBe(true);
  });

  it('reads nothing for a type with no companion row', async () => {
    const other = 'AWS::CodeDeploy::DeploymentGroup';
    expect(REMNANT_COMPANION_READERS[other]).toBeUndefined();
    failedCreate(other, { Name: REMNANT });
    vi.spyOn(provider, 'delete').mockResolvedValue(undefined);

    await runCreate(other);

    expect(calls).not.toContain('GetResourceCommand');
    expect(mockLambdaSend).not.toHaveBeenCalled();
  });
});
