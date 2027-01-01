import { Command, Option } from 'commander';
import { withDependencyStacks } from './deploy/dependency-closure.js';
import type { DiffTreeNode } from './diff-recursive.js';
import { stacksTheDeployRuns } from './diff-recursive/previewed-stacks.js';
import {
  createStackTreeReader,
  type StackTreeOptions,
  type StackTreeReader,
} from './diff-recursive/stack-trees.js';
import {
  appOptions,
  commonOptions,
  contextOptions,
  exclusivelyOption,
  noCfnFallbackOption,
  parseContextOptions,
  regionOption,
  stateOptions,
  useCdkBootstrapAssetsOption,
} from '../options.js';
import { refuseInvalidStackTags, resolveStackTagsOverride } from '../options/stack-tags.js';
import { resolveApp, resolveSkipPrefix, resolveStateBucketWithDefault } from '../config-loader.js';
import {
  exportInferredRegionForSdk,
  foldRegionOption,
  legacyStateBucketFallbackRegion,
  resolveEffectiveRegion,
  type EffectiveRegion,
} from '../region-options.js';
import {
  matchStacks,
  refuseStackNameRegionCollisions,
  renderNoStackMatch,
} from '../stack-matcher.js';
import {
  refuseMalformedNestedTemplateTrees,
  refuseRemoteNestedStackRows,
} from './nested-template-preflight.js';
import { loadProviderClasses } from '../../provisioning/register-providers.js';
import { withSkipPrefix } from '../../provisioning/resource-name.js';
import type { AssemblyStack } from '../../synthesis/assembly-reader.js';
import { refuseFailedLookups } from '../../synthesis/failed-lookups.js';
import { containsMacro } from '../../synthesis/macro-detector.js';
import { macroCarryingNestedTemplates } from '../../synthesis/nested-macro-expansion.js';
import type { StackMessageLevel } from '../../synthesis/stack-messages.js';
import {
  isPreSynthesizedAssembly,
  synthesisStatusMessage,
  Synthesizer,
} from '../../synthesis/synthesizer.js';
import {
  readPluginFindings,
  REPORT_VALIDATION_ERRORS_ONLY,
  validationReportStamp,
} from '../../synthesis/validation-report.js';
import { AwsClients, setAwsClients } from '../../utils/aws-clients.js';
import { bold, cyan, gray, green, red, yellow } from '../../utils/colors.js';
import { safeMsg } from '../../utils/display-safe.js';
import { CdkdError, withErrorHandling } from '../../utils/error-handler.js';
import { type CollectedWarning, withWarningSink } from '../../utils/log-warning-sink.js';
import { getLogger } from '../../utils/logger.js';
import { applyRoleArnIfSet } from '../../utils/role-arn.js';

const MAX_LISTED_CONSTRUCTS = 10;

interface ValidateCommandOptions extends StackTreeOptions {
  app?: string;
  output: string;
  stateBucket?: string;
  roleArn?: string;
  verbose?: boolean;
  context?: string[];
  lookups?: boolean;
  strict?: boolean;
}

interface Finding {
  level: StackMessageLevel;
  subject?: string;
  message: string;
  details?: string[];
}

class ValidationFailedError extends CdkdError {
  readonly silent: boolean = true;

  constructor() {
    super('validation failed', 'VALIDATION_FAILED');
    this.name = 'ValidationFailedError';
    Object.setPrototypeOf(this, ValidationFailedError.prototype);
  }
}

async function validateCommand(
  stackPatterns: string[],
  options: ValidateCommandOptions
): Promise<void> {
  return withSkipPrefix(resolveSkipPrefix({ prefixUserSuppliedNames: false, quiet: true }), () =>
    runValidate(stackPatterns, options)
  );
}

async function runValidate(
  stackPatterns: string[],
  options: ValidateCommandOptions
): Promise<void> {
  const logger = getLogger();
  if (options.verbose) logger.setLevel('debug');

  foldRegionOption(options);
  await applyRoleArnIfSet({ roleArn: options.roleArn, region: options.region });
  const app = resolveApp(options.app);
  if (!app) {
    throw new Error(
      'No app command specified. Use --app, set CDKD_APP env var, or add "app" to cdk.json'
    );
  }
  const effectiveRegion = await resolveEffectiveRegion(options);
  exportInferredRegionForSdk(effectiveRegion);

  logger.info(synthesisStatusMessage(app, 'Synthesizing CDK app...'));
  const staleReport = isPreSynthesizedAssembly(app)
    ? undefined
    : validationReportStamp(options.output);
  const result = await new Synthesizer().synthesize({
    app,
    output: options.output,
    ...(options.region && { region: options.region }),
    ...(options.profile && { profile: options.profile }),
    context: { ...parseContextOptions(options.context), ...REPORT_VALIDATION_ERRORS_ONLY },
    ...(options.lookups !== undefined && { lookups: options.lookups }),
    deferMacroExpansion: true,
    failedLookupsCheckedByCaller: true,
  });
  const allStacks = result.stacks;
  const named =
    stackPatterns.length > 0
      ? matchStacks(allStacks, stackPatterns, { dedupe: 'identity' })
      : allStacks;
  if (named.length === 0) throw new Error(renderNoStackMatch(stackPatterns, allStacks));
  const stateBucket = once(() =>
    resolveStateBucketWithDefault(
      options.stateBucket,
      effectiveRegion.region,
      legacyStateBucketFallbackRegion(effectiveRegion)
    )
  );
  const stacks = await stacksToValidate(named, allStacks, options, effectiveRegion, stateBucket);

  logger.info(safeMsg`Validating ${stacks.length} of ${allStacks.length} stack(s)...`);
  const sections: Array<[title: string, findings: Finding[]]> = [
    ['Validation plugins', pluginFindings(result.assemblyDir, stacks, allStacks, staleReport)],
    ['Construct annotations', annotationFindings(stacks)],
    [
      'Deploy checks',
      [
        ...refusalFindings(() => refuseFailedLookups(stacks, allStacks, result.failedLookups)),
        ...(await deployCheckFindings(stacks, allStacks, options, effectiveRegion, stateBucket)),
      ],
    ],
  ];
  report(sections, stacks.length, options.strict === true);
}

function once<T>(run: () => Promise<T>): () => Promise<T> {
  let answer: Promise<T> | undefined;
  return () => (answer ??= run());
}

async function stacksToValidate(
  named: AssemblyStack[],
  allStacks: AssemblyStack[],
  options: ValidateCommandOptions,
  effectiveRegion: EffectiveRegion,
  stateBucket: () => Promise<string>
): Promise<AssemblyStack[]> {
  const awsClients = new AwsClients({
    region: effectiveRegion.region,
    ...(options.profile && { profile: options.profile }),
  });
  try {
    return await stacksTheDeployRuns({
      selected: named,
      allStacks,
      options,
      effectiveRegion,
      awsClients,
      stateBucket,
    });
  } catch (error) {
    // No state bucket: the deploy checks report it, and the other sections still run.
    getLogger().debug(
      safeMsg`Dependencies CloudFormation manages could not be told apart: ${errorText(error)}`
    );
    return withDependencyStacks(named, allStacks);
  } finally {
    awsClients.destroy();
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : safeMsg`${error}`;
}

function pluginFindings(
  assemblyDir: string,
  stacks: readonly AssemblyStack[],
  allStacks: readonly AssemblyStack[],
  staleReport: string | undefined
): Finding[] {
  try {
    return readPluginFindings(assemblyDir, stacks, allStacks, staleReport).map((found) => {
      const listed = found.constructs.slice(0, MAX_LISTED_CONSTRUCTS);
      const more = found.constructs.length - listed.length;
      return {
        level: found.level,
        subject: found.rule === undefined ? found.plugin : `${found.plugin} ${found.rule}`,
        message: found.message,
        details: [
          ...listed.map((path) => `at ${path}`),
          ...(more > 0 ? [`and ${more} more`] : []),
          ...(found.fix === undefined ? [] : [`fix: ${found.fix}`]),
        ],
      };
    });
  } catch (error) {
    return [{ level: 'error', message: errorText(error) }];
  }
}

function annotationFindings(stacks: readonly AssemblyStack[]): Finding[] {
  return stacks.flatMap((stack) =>
    (stack.messages ?? []).map(({ level, path, message }) => ({
      level,
      subject: path.replace(/^\//, ''),
      message,
    }))
  );
}

function refusalFindings(check: () => void, subject?: string): Finding[] {
  try {
    check();
    return [];
  } catch (error) {
    return [{ level: 'error', ...(subject && { subject }), message: errorText(error) }];
  }
}

/** The two passes of `cdkd deploy`: on the declared regions, then on the resolved ones. */
function nameCollisionFindings(
  stacks: readonly AssemblyStack[],
  allStacks: readonly AssemblyStack[]
): {
  findings: Finding[];
  /** Unset when the declared regions already decide every shared name. */
  resolved?: (regionOf: (stack: AssemblyStack) => Promise<string>) => Promise<Finding[]>;
} {
  const deployed = new Set(stacks);
  const check = (
    sharing: readonly AssemblyStack[],
    regionOf: (stack: AssemblyStack) => string | undefined
  ): Finding[] =>
    refusalFindings(() => refuseStackNameRegionCollisions(sharing, regionOf, deployed));

  const findings: Finding[] = [];
  const undecided: AssemblyStack[][] = [];
  for (const name of new Set([...deployed].map(({ stackName }) => stackName))) {
    const sharing = allStacks.filter(
      (stack) => stack.stackName === name && (deployed.has(stack) || stack.region !== undefined)
    );
    if (sharing.length < 2) continue;
    const found = check(sharing, (stack) => stack.region);
    findings.push(...found);
    if (found.length === 0 && sharing.some(({ region }) => region === undefined)) {
      undecided.push(sharing);
    }
  }
  if (undecided.length === 0) return { findings };

  const resolveOne = async (
    sharing: AssemblyStack[],
    regionOf: (stack: AssemblyStack) => Promise<string>
  ): Promise<Finding[]> => {
    try {
      const regions = new Map(
        await Promise.all(sharing.map(async (s) => [s, await regionOf(s)] as const))
      );
      return check(sharing, (stack) => regions.get(stack));
    } catch (error) {
      const message = `Whether stacks share a name in one region could not be checked: ${errorText(error)}`;
      return [{ level: 'error', subject: sharing[0]!.stackName, message }];
    }
  };
  return {
    findings,
    resolved: async (regionOf) =>
      (await Promise.all(undecided.map((sharing) => resolveOne(sharing, regionOf)))).flat(),
  };
}

async function deployCheckFindings(
  stacks: AssemblyStack[],
  allStacks: AssemblyStack[],
  options: ValidateCommandOptions,
  effectiveRegion: EffectiveRegion,
  stateBucket: () => Promise<string>
): Promise<Finding[]> {
  const collisions = nameCollisionFindings(stacks, allStacks);
  const findings: Finding[] = [...collisions.findings];
  let checking: { subject: string; stackName: string } | undefined;
  const collect = ({ message, refusalOf }: CollectedWarning): void => {
    const nested = refusalOf !== undefined && refusalOf !== checking?.stackName;
    const subject = nested ? refusalOf : checking?.subject;
    findings.push({
      level: refusalOf === undefined ? 'info' : 'warning',
      ...(subject && { subject }),
      message,
    });
  };
  const checkable = new Set<AssemblyStack>();
  for (const stack of stacks) {
    findings.push(
      ...refusalFindings(
        () =>
          refuseInvalidStackTags(
            [stack],
            resolveStackTagsOverride(undefined, () => undefined)
          ),
        stack.displayName
      )
    );
    // Expanding a macro needs a CloudFormation change set, and this command creates nothing.
    if (containsMacro(stack.template) || macroCarryingNestedTemplates(stack).length > 0) {
      findings.push({
        level: 'warning',
        subject: stack.displayName,
        message:
          'Not checked: the stack uses CloudFormation macros, which only a CloudFormation ' +
          'change set can expand. cdkd diff expands them and runs these checks.',
      });
      continue;
    }
    const nested = [
      ...refusalFindings(() => refuseMalformedNestedTemplateTrees([stack]), stack.displayName),
      ...refusalFindings(() => refuseRemoteNestedStackRows([stack]), stack.displayName),
    ];
    findings.push(...nested);
    if (nested.length === 0) checkable.add(stack);
  }
  if (checkable.size === 0 && !collisions.resolved) return findings;
  await withWarningSink(collect, () =>
    checkStacks(
      stacks,
      allStacks,
      options,
      effectiveRegion,
      stateBucket,
      findings,
      (subject, stack) => {
        checking = { subject, stackName: stack.stackName };
        return checkable.has(stack);
      },
      collisions.resolved
    )
  );
  return findings;
}

async function checkStacks(
  stacks: AssemblyStack[],
  allStacks: AssemblyStack[],
  options: ValidateCommandOptions,
  effectiveRegion: EffectiveRegion,
  stateBucketOf: () => Promise<string>,
  findings: Finding[],
  checksStack: (subject: string, stack: AssemblyStack) => boolean,
  collisions: ReturnType<typeof nameCollisionFindings>['resolved']
): Promise<void> {
  const logger = getLogger();
  const providerClasses = await loadProviderClasses();
  const awsClients = new AwsClients({
    region: effectiveRegion.region,
    ...(options.profile && { profile: options.profile }),
  });
  setAwsClients(awsClients);
  let reader: StackTreeReader | undefined;
  try {
    const stateBucket = await stateBucketOf();
    reader = createStackTreeReader({
      targetStacks: stacks,
      allStacks,
      options,
      effectiveRegion,
      stateBucket,
      awsClients,
      providerClasses,
      stackTagsOverride: resolveStackTagsOverride(undefined, (line) => logger.warn(line)),
      recursive: true,
      announce: false,
      withoutFlags: true,
    });
    if (collisions) findings.push(...(await collisions(reader.regionOf)));
    for (const stack of reader.ordered) {
      const subject = reader.shownName(stack);
      if (!checksStack(subject, stack)) continue;
      try {
        const { tree } = await reader.read(stack);
        findings.push(...blockingFindings(tree));
      } catch (error) {
        findings.push({
          level: 'error',
          subject,
          message: `Could not be checked: ${errorText(error)}`,
        });
      }
    }
  } catch (error) {
    findings.push({
      level: 'error',
      message: `The deploy checks could not run: ${errorText(error)}`,
    });
  } finally {
    reader?.destroy();
    awsClients.destroy();
  }
}

function blockingFindings(node: DiffTreeNode): Finding[] {
  return [
    ...node.blocking.map((message): Finding => ({
      level: 'error',
      subject: node.displayName,
      message,
    })),
    ...node.children.flatMap(blockingFindings),
  ];
}

const MARKS: Record<StackMessageLevel, string> = {
  error: red('✗'),
  warning: yellow('⚠'),
  info: cyan('ℹ'),
};

function lines(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => line.trim() !== '');
}

function report(
  sections: ReadonlyArray<[title: string, findings: Finding[]]>,
  stackCount: number,
  strict: boolean
): void {
  const logger = getLogger();
  for (const [title, findings] of sections) {
    if (findings.length === 0) continue;
    logger.info(safeMsg`\n${bold(title)}`);
    for (const { level, subject, message, details = [] } of findings) {
      const [first = '', ...rest] = lines(message);
      const lead = subject === undefined ? '' : `${bold(subject)}: `;
      logger.info(safeMsg`  ${MARKS[level]} ${lead}${first}`);
      for (const line of [...rest, ...details.flatMap(lines)]) {
        logger.info(safeMsg`      ${gray(line)}`);
      }
    }
  }
  const all = sections.flatMap(([, findings]) => findings);
  const errors = all.filter(({ level }) => level === 'error').length;
  const warnings = all.filter(({ level }) => level === 'warning').length;
  const found = `${errors} error(s) and ${warnings} warning(s) in ${stackCount} stack(s)`;
  if (errors > 0 || (strict && warnings > 0)) {
    logger.error(safeMsg`\n✗ Validation failed: ${found}.${errors > 0 ? '' : ' --strict is set.'}`);
    throw new ValidationFailedError();
  }
  logger.info(
    warnings > 0
      ? safeMsg`\n${green('✓')} Validation passed: ${found}.`
      : safeMsg`\n${green('✓')} Validation found no problems in ${stackCount} stack(s).`
  );
}

export function createValidateCommand(): Command {
  const cmd = new Command('validate')
    .description(
      'Experimental. Report the problems that would stop a deploy of the app: validation plugins, ' +
        "construct annotations and cdkd's own checks. Changes nothing in AWS"
    )
    .argument(
      '[stacks...]',
      "Stack name(s) to validate; every stack of the app when omitted. Accepts CDK display paths (e.g. 'MyStage/Api') with wildcards ('MyStage/*'), or exact physical CloudFormation names (e.g. 'MyStage-Api')."
    )
    .addOption(new Option('--strict', 'Exit with code 1 on warnings too').default(false))
    .addOption(exclusivelyOption('validate'))
    .addOption(useCdkBootstrapAssetsOption)
    .addOption(noCfnFallbackOption)
    .action(withErrorHandling(validateCommand));
  [...commonOptions, ...appOptions, ...stateOptions, ...contextOptions].forEach((opt) =>
    cmd.addOption(opt)
  );
  cmd.addOption(regionOption);
  return cmd;
}
