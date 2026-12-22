/**
 * AWS Emulator mixed mode: real-AWS exceptions never apply to synth, so the CDK app child gets the
 * emulator's env and keys.
 */
let transform: ((env: Record<string, string>) => Record<string, string>) | undefined;

export function setChildProcessAwsEnv(
  fn: ((env: Record<string, string>) => Record<string, string>) | undefined
): void {
  transform = fn;
}

export function childProcessAwsEnv(env: Record<string, string>): Record<string, string> {
  return transform ? transform({ ...env }) : env;
}
