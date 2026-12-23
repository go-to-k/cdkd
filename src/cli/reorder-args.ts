export const VALUE_OPTIONS = new Set([
  '--accept-refused',
  '--allow-change',
  '--allow-unsupported-properties',
  '--allow-unsupported-types',
  '--api',
  '--app',
  '--asset-bucket',
  '--asset-publish-concurrency',
  '--assume-host',
  '--bearer-token',
  '--bootstrap-kms-key-id',
  '--ca-bundle',
  '--cfn-child-stack-name',
  '--cfn-stack-name',
  '--cluster',
  '--concurrency',
  '--container-host',
  '--container-repo',
  '--context',
  '--count',
  '--debug-port',
  '--debug-port-base',
  '--drop-failed',
  '--ecr-role-arn',
  '--emulate-role-via',
  '--env-vars',
  '--event',
  '--fail-on',
  '--format',
  '--host',
  '--host-port',
  '--image-build-arg',
  '--image-build-concurrency',
  '--image-build-secret',
  '--image-context',
  '--image-override',
  '--image-target',
  '--keep',
  '--kvs-file',
  '--layer-role-arn',
  '--lb-port',
  '--legacy-bucket',
  '--max-tasks',
  '--mtls-cert',
  '--mtls-key',
  '--mtls-truststore',
  '--new-bucket',
  '--older-than',
  '--origin',
  '--orphan',
  '--output',
  '--outputs-file',
  '--override-file',
  '--parameter',
  '--per-lambda-concurrency',
  '--pin-cc-api',
  '--platform',
  '--port',
  '--prefer-sdk-route',
  '--profile',
  '--proxy-port',
  '--record-resource-mapping',
  '--recreate-via-cc-api',
  '--recreate-via-sdk-provider',
  '--region',
  '--replace-resource',
  '--require-approval',
  '--resource',
  '--resource-mapping',
  '--resource-mapping-inline',
  '--resource-timeout',
  '--resource-warn-after',
  '--restart-policy',
  '--revision',
  '--role-arn',
  '--run',
  '--run-hook-payload',
  '--run-hook-payload-file',
  '--session-id',
  '--shadow-ready-timeout',
  '--stack',
  '--stack-concurrency',
  '--stack-region',
  '--stage',
  '--state-bucket',
  '--state-kms-key-id',
  '--state-prefix',
  '--tags',
  '--template',
  '--timeout',
  '--tls-cert',
  '--tls-key',
  '--wait-timeout',
  '-O',
  '-a',
  '-c',
  '-t',
]);

/** Options whose value may be left out, and the commands that take them. */
export const OPTIONAL_VALUE_OPTIONS: ReadonlyMap<string, readonly string[]> = new Map([
  ['--assume-role', ['local']],
  ['--assume-task-role', ['local']],
  ['--from-cfn-stack', ['local']],
  ['--migrate-from-cloudformation', ['import']],
]);

/** Commander reads a global option only after the subcommand. */
export function reorderArgs(argv: string[], subcommands: ReadonlySet<string>): string[] {
  const prefix = argv.slice(0, 2);
  const userArgs = argv.slice(2);

  const isOptionalValue = (i: number): boolean => {
    const owners = OPTIONAL_VALUE_OPTIONS.get(userArgs[i - 1] ?? '');
    return (
      owners !== undefined &&
      !owners.includes(userArgs[i]!) &&
      userArgs.slice(i + 1).some((arg) => owners.includes(arg))
    );
  };
  const cmdIndex = userArgs.findIndex(
    (arg, i) =>
      subcommands.has(arg) && !VALUE_OPTIONS.has(userArgs[i - 1] ?? '') && !isOptionalValue(i)
  );
  if (cmdIndex <= 0) return argv;

  const beforeCmd = userArgs.slice(0, cmdIndex);
  const cmdAndAfter = userArgs.slice(cmdIndex);
  return [...prefix, ...cmdAndAfter, ...beforeCmd];
}
