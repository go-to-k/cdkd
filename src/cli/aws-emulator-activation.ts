import { readFileSync } from 'node:fs';

import {
  resolveAwsEmulatorOption,
  resolveWorkloadAwsWiring,
  setActiveWorkloadAwsWiring,
  setAwsEndpointOverride,
} from 'cdk-local/internal';

import { safeMsg } from '../utils/display-safe.js';
import { CdkdError } from '../utils/error-handler.js';
import { getLogger } from '../utils/logger.js';

export async function activateAwsEmulatorForCommand(
  flag: string | boolean | undefined
): Promise<void> {
  try {
    // Leave image preparation to runDetached, which pulls only when a handler needs the forwarder.
    const wiring = await resolveWorkloadAwsWiring({ awsEmulator: resolveAwsEmulatorOption(flag) });
    // Held so its exit hook disposes the CA / trust-store temp copies.
    setActiveWorkloadAwsWiring(wiring);
    const endpoint = wiring.emulatorEndpoint;
    if (wiring.mode !== 'emulator' || endpoint === undefined) {
      throw new Error('--aws-emulator: the AWS Emulator wiring did not resolve to an endpoint.');
    }
    setAwsEndpointOverride({
      endpoint: endpoint.url,
      ...(wiring.caHostPath !== undefined && { caPem: readFileSync(wiring.caHostPath, 'utf8') }),
      ...(wiring.emulatorCredentials !== undefined && { credentials: wiring.emulatorCredentials }),
    });
    const url = endpoint.url;
    getLogger().info(safeMsg`Using AWS Emulator at ${url} for every AWS call.`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CdkdError(
      message + plainHttpHint(message),
      'AWS_EMULATOR_UNAVAILABLE',
      err instanceof Error ? err : undefined
    );
  }
}

/** Keyed on cdk-local's health-check message; keep in sync. */
export function plainHttpHint(message: string): string {
  const m =
    /^--aws-emulator http:\/\/(\S+?): no AWS Emulator answers its health check at \S+ \((HPE_[A-Z_]+)\)/.exec(
      message
    );
  if (m === null) return '';
  const httpsUrl = `https://${m[1]!}`;
  return safeMsg` The port answered, but not in plain HTTP (${m[2]!}): if this port is AWS Emulator, it serves HTTPS, so use --aws-emulator ${httpsUrl}.`;
}
