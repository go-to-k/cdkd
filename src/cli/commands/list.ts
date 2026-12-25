import { Command } from 'commander';
import {
  appOptions,
  commonOptions,
  contextOptions,
  regionOption,
  parseContextOptions,
} from '../options.js';
import { getLogger, reserveStdoutForPayload } from '../../utils/logger.js';
import { applyRoleArnIfSet } from '../../utils/role-arn.js';
import { foldRegionOption } from '../region-options.js';
import { withErrorHandling } from '../../utils/error-handler.js';
import { Synthesizer, type SynthesisOptions } from '../../synthesis/synthesizer.js';
import type { StackInfo } from '../../synthesis/assembly-reader.js';
import { resolveApp } from '../config-loader.js';
import { matchStacks, renderNoStackMatch, stacksForDependency } from '../stack-matcher.js';
import { toYaml } from '../../utils/yaml.js';
import { displaySafe, stringifyJsonPayload } from '../../utils/display-safe.js';
import { writeStdout } from '../../utils/terminal-write.js';

interface LongStackRecord {
  id: string;
  name: string;
  environment: {
    account: string;
    region: string;
  };
  dependencies?: string[];
}

interface DependencyRecord {
  id: string;
  dependencies: string[];
}

function sortByDependency(stacks: StackInfo[]): StackInfo[] {
  // Key by object: stacks in two Stages can share a physical name.
  const visited = new Set<StackInfo>();
  const result: StackInfo[] = [];

  const visit = (stack: StackInfo, ancestors: Set<StackInfo>): void => {
    if (visited.has(stack)) return;
    if (ancestors.has(stack)) return;
    ancestors.add(stack);
    for (const depName of stack.dependencyNames) {
      for (const dep of stacksForDependency(depName, stack, stacks)) visit(dep, ancestors);
    }
    ancestors.delete(stack);
    if (!visited.has(stack)) {
      visited.add(stack);
      result.push(stack);
    }
  };

  for (const stack of stacks) {
    visit(stack, new Set());
  }

  return result;
}

/**
 * Manifest fields need displaySafe: neither JSON.stringify nor yaml escapes DEL, C1, U+2028/U+2029
 * or bidi overrides.
 */
function toLongRecord(stack: StackInfo, includeDeps: boolean): LongStackRecord {
  const record: LongStackRecord = {
    id: displaySafe(stack.displayName),
    name: displaySafe(stack.stackName),
    environment: {
      // asciiOnly: plain displaySafe keeps zero-width characters.
      account: displaySafe(stack.account ?? 'unknown-account', { asciiOnly: true }),
      region: displaySafe(stack.region ?? 'unknown-region', { asciiOnly: true }),
    },
  };
  if (includeDeps) {
    record.dependencies = stack.dependencyNames.map((name) => displaySafe(name));
  }
  return record;
}

async function listCommand(
  patterns: string[],
  options: {
    app?: string;
    output: string;
    verbose: boolean;
    region?: string;
    profile?: string;
    roleArn?: string;
    context?: string[];
    lookups?: boolean;
    long: boolean;
    showDependencies: boolean;
    json: boolean;
  }
): Promise<void> {
  const logger = getLogger();

  if (options.verbose) {
    logger.setLevel('debug');
  }

  // Unconditional and before anything prints: every list mode writes a machine-consumable payload
  // to stdout.
  reserveStdoutForPayload();

  foldRegionOption(options);
  await applyRoleArnIfSet({ roleArn: options.roleArn, region: options.region });

  const app = resolveApp(options.app);
  if (!app) {
    throw new Error(
      'No app command specified. Use --app, set CDKD_APP env var, or add "app" to cdk.json'
    );
  }

  logger.debug('Listing stacks...');
  logger.debug('App command:', app);

  const synthesizer = new Synthesizer();
  const context = parseContextOptions(options.context);
  const synthOptions: SynthesisOptions = {
    app,
    output: options.output,
    ...(options.region && { region: options.region }),
    ...(options.profile && { profile: options.profile }),
    ...(Object.keys(context).length > 0 && { context }),
    ...(options.lookups !== undefined && { lookups: options.lookups }),
    deferMacroExpansion: true,
    failedLookupsCheckedByCaller: true,
  };

  const result = await synthesizer.synthesize(synthOptions);
  const allStacks = result.stacks;

  if (allStacks.length === 0) {
    throw new Error(renderNoStackMatch(patterns, allStacks));
  }

  const selected =
    patterns.length > 0 ? matchStacks(allStacks, patterns, { dedupe: 'identity' }) : allStacks;

  if (selected.length === 0) {
    throw new Error(renderNoStackMatch(patterns, allStacks));
  }

  const sorted = sortByDependency(selected);

  if (options.long) {
    const records = sorted.map((s) => toLongRecord(s, options.showDependencies));
    emitStructured(records, options.json);
    return;
  }

  if (options.showDependencies) {
    const records: DependencyRecord[] = sorted.map((s) => ({
      id: formatDisplayId(s),
      dependencies: s.dependencyNames.map((name) => displaySafe(name)),
    }));
    emitStructured(records, options.json);
    return;
  }

  for (const stack of sorted) {
    writeStdout(`${formatDisplayId(stack)}\n`);
  }
}

/**
 * Not describeStack: this is CDK CLI's display-id order, fed back to `cdkd deploy`, and must not
 * be quoted.
 */
function formatDisplayId(stack: StackInfo): string {
  const displayName = displaySafe(stack.displayName);
  // Compare RAW values: sanitizing can collapse two different names into one.
  return stack.displayName === stack.stackName
    ? displayName
    : `${displayName} (${displaySafe(stack.stackName)})`;
}

function emitStructured(payload: object, asJson: boolean): void {
  if (asJson) {
    process.stdout.write(`${stringifyJsonPayload(payload)}\n`);
    return;
  }
  process.stdout.write(toYaml(payload));
}

export function createListCommand(): Command {
  const cmd = new Command('list')
    .alias('ls')
    .description('List all stacks in the CDK app')
    .argument(
      '[stacks...]',
      "Stack name pattern(s). Accepts CDK display paths (e.g. 'MyStage/Api') with wildcards ('MyStage/*', '**'), or exact physical CloudFormation names (e.g. 'MyStage-Api')."
    )
    .option('-l, --long', 'Display environment information for each stack', false)
    .option('-d, --show-dependencies', 'Display stack dependency information for each stack', false)
    .option('--json', 'Output as JSON instead of YAML for --long / --show-dependencies', false)
    .action(withErrorHandling(listCommand));

  [...commonOptions, ...appOptions, ...contextOptions].forEach((opt) => cmd.addOption(opt));

  cmd.addOption(regionOption);

  return cmd;
}
