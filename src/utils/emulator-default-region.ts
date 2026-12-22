/**
 * The `AWS_REGION` copied from the emulator is only a default: rank it below the stack or state
 * region (read env via `namedEnvAwsRegion`).
 */

import {
  ambientDefaultRegion,
  namedEnvAwsRegion,
  setAmbientDefaultRegion,
} from 'cdk-local/internal';

export { namedEnvAwsRegion };

export function recordEmulatorDefaultRegion(region: string): void {
  setAmbientDefaultRegion(region);
}

export function emulatorDefaultRegion(): string | undefined {
  return ambientDefaultRegion();
}

export function resetEmulatorDefaultRegionForTests(): void {
  setAmbientDefaultRegion(undefined);
}
