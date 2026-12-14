import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

const mockResolve = vi.fn();
const ensureImage = vi.fn();
vi.mock('cdk-local/internal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('cdk-local/internal')>();
  return {
    ...actual,
    resolveWorkloadAwsWiring: (...a: unknown[]) => mockResolve(...a),
    ensureForwarderImage: (skipPull: boolean) => ensureImage(skipPull),
  };
});

import {
  getActiveWorkloadAwsWiring,
  getAwsEndpointOverride,
  setActiveWorkloadAwsWiring,
  setAwsEndpointOverride,
} from 'cdk-local/internal';
import { activateAwsEmulatorForCommand } from '../../../src/cli/aws-emulator-activation.js';
import { prepareLocalLoopbackForwarder } from '../../../src/local/local-aws-wiring.js';
import { CdkdError } from '../../../src/utils/error-handler.js';
import { getLogger } from '../../../src/utils/logger.js';

/**
 * go-to-k/cdkd#6138: a NON-local command's `--aws-emulator` activation —
 * its own error code and wording, never `cdkd local`'s.
 */
afterEach(() => {
  mockResolve.mockReset();
  setAwsEndpointOverride(undefined);
  setActiveWorkloadAwsWiring(undefined);
});

describe('activateAwsEmulatorForCommand', () => {
  it('installs the endpoint, CA and keys as the override, and says so without "workload container"', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-emu-act-'));
    const ca = join(dir, 'ca.pem');
    writeFileSync(ca, 'PEM');
    mockResolve.mockImplementationOnce(({ skipPull }: { skipPull?: boolean }) => ({
      skipPull,
      mode: 'emulator',
      emulatorEndpoint: { url: 'https://127.0.0.1:9331', port: 9331 },
      caHostPath: ca,
      emulatorCredentials: { accessKeyId: 'EMU', secretAccessKey: 's' },
      env: {},
      scrubEnvKeys: [],
      mounts: [],
      loopbackPorts: [],
      probeHealth: true,
      dispose: () => {},
    }));
    const info = vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
    try {
      await activateAwsEmulatorForCommand('https://127.0.0.1:9331');
      expect(mockResolve).toHaveBeenCalledWith(
        expect.objectContaining({ awsEmulator: 'https://127.0.0.1:9331' })
      );
      expect(getAwsEndpointOverride()).toEqual({
        endpoint: 'https://127.0.0.1:9331',
        caPem: 'PEM',
        credentials: { accessKeyId: 'EMU', secretAccessKey: 's' },
      });
      // Held, so its exit hook disposes the CA temp copy.
      expect(getActiveWorkloadAwsWiring()?.caHostPath).toBe(ca);
      // #8292: an ordinary command needs no Docker image at activation.
      // When a custom resource actually needs the loopback forwarder, let
      // cdk-local inspect the cache and pull on a miss.
      expect(ensureImage).not.toHaveBeenCalled();
      await prepareLocalLoopbackForwarder(getActiveWorkloadAwsWiring()!);
      expect(ensureImage).toHaveBeenCalledWith(false);
      const lines = info.mock.calls.map((c) => String(c[0]));
      expect(lines).toEqual(['Using AWS Emulator at https://127.0.0.1:9331 for every AWS call.']);
    } finally {
      info.mockRestore();
    }
  });

  it('a wiring that is not in emulator mode is refused, never run on without an override', async () => {
    mockResolve.mockResolvedValueOnce({
      mode: 'forward',
      env: {},
      scrubEnvKeys: [],
      mounts: [],
      loopbackPorts: [],
      probeHealth: false,
      dispose: () => {},
    });
    const err = await activateAwsEmulatorForCommand('https://127.0.0.1:1').catch((e: unknown) => e);
    expect((err as CdkdError).code).toBe('AWS_EMULATOR_UNAVAILABLE');
    expect(getAwsEndpointOverride()).toBeUndefined();
  });

  it('an unreachable emulator is AWS_EMULATOR_UNAVAILABLE, not the cdkd local code', async () => {
    mockResolve.mockRejectedValueOnce(new Error('--aws-emulator https://127.0.0.1:1: no AWS Emulator answers'));
    const err = await activateAwsEmulatorForCommand('https://127.0.0.1:1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CdkdError);
    expect((err as CdkdError).code).toBe('AWS_EMULATOR_UNAVAILABLE');
    expect((err as CdkdError).message).toMatch(/no AWS Emulator answers/);
    expect(getAwsEndpointOverride()).toBeUndefined();
  });
});
