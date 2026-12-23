const VALUE_OPTIONS = new Set([
  '-a',
  '--app',
  '-c',
  '--context',
  '--output',
  '--profile',
  '--region',
  '--role-arn',
  '--state-bucket',
  '--state-prefix',
]);

/** Commander reads a global option only after the subcommand. */
export function reorderArgs(argv: string[], subcommands: ReadonlySet<string>): string[] {
  const prefix = argv.slice(0, 2);
  const userArgs = argv.slice(2);

  const cmdIndex = userArgs.findIndex(
    (arg, i) => subcommands.has(arg) && !VALUE_OPTIONS.has(userArgs[i - 1] ?? '')
  );
  if (cmdIndex <= 0) return argv;

  const beforeCmd = userArgs.slice(0, cmdIndex);
  const cmdAndAfter = userArgs.slice(cmdIndex);
  return [...prefix, ...cmdAndAfter, ...beforeCmd];
}
