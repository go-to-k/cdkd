import { Command, InvalidArgumentError, Option } from 'commander';
import { findRefactorHints, withMovedTo } from '../../analyzer/refactor-hints.js';
import { checkAllowedChanges } from './diff-recursive/allow-change.js';
import { allowChangeOption, resolveAllowChange } from './allow-change.js';
import { nodeHasOtherChanges } from './diff-recursive/tree.js';
import {
  appOptions,
  commonOptions,
  regionOption,
  stateOptions,
  stackOptions,
  contextOptions,
  parseContextOptions,
  useCdkBootstrapAssetsOption,
  noCfnFallbackOption,
  diffUpdatePolicyOptions,
  diffReplaceResourceOption,
  diffPrefixUserSuppliedNamesOption,
} from '../options.js';
import { resolveStackTagsOverride, stackTagsOption } from '../options/stack-tags.js';
import { getLogger } from '../../utils/logger.js';
import { withErrorHandling, CdkdError } from '../../utils/error-handler.js';
import { safeMsg, stringifyJsonPayload } from '../../utils/display-safe.js';
import {
  Synthesizer,
  synthesisStatusMessage,
  type SynthesisOptions,
} from '../../synthesis/synthesizer.js';
import { refuseFailedLookups } from '../../synthesis/failed-lookups.js';
import { setAwsClients, AwsClients } from '../../utils/aws-clients.js';
import { applyRoleArnIfSet } from '../../utils/role-arn.js';
import {
  exportInferredRegionForSdk,
  foldRegionOption,
  legacyStateBucketFallbackRegion,
  resolveEffectiveRegion,
  stackRegionResolver,
} from '../region-options.js';
import { warnDeprecatedReplacementFlags } from '../deprecated-replacement-flags.js';
import { resolveApp, resolveSkipPrefix, resolveStateBucketWithDefault } from '../config-loader.js';
import {
  matchStacks,
  describeStack,
  partitionTopLevel,
  renderAllLeftOutStageStacks,
  renderAllNoTopLevelStacks,
  renderNoStackMatch,
} from '../stack-matcher.js';
import { loadProviderClasses } from '../../provisioning/register-providers.js';
import { withSkipPrefix } from '../../provisioning/resource-name.js';
import type { ChangeAllowance } from '../../analyzer/allow-change.js';
import { PERMISSIONS_NO_LONGER_CANCEL, type SecurityDiff } from '../../analyzer/security-diff.js';
import {
  diffTreeToJson,
  renderDiffTree,
  treeHasChanges,
  countBlocking,
  treeDestructiveChanges,
  treeIsWorthRendering,
  type DiffTreeNode,
} from './diff-recursive.js';
import { formatDestructiveChange } from '../../analyzer/destructive-changes.js';
import { checkReplaceResourceOptions } from './deploy/replace-resource-checks.js';
import { S3StateBackend } from '../../state/s3-state-backend.js';
import { selectDeployStacks } from './deploy/cfn-managed-dependencies.js';
import { createStackTreeReader, type StackTreeReader } from './diff-recursive/stack-trees.js';

function treeNodes(node: DiffTreeNode): DiffTreeNode[] {
  return [node, ...node.children.flatMap(treeNodes)];
}

function securityDiffOf(node: DiffTreeNode, allowance?: ChangeAllowance): Promise<SecurityDiff> {
  if (node.securityDiff === undefined) {
    throw new CdkdError(
      safeMsg`No security diff for stack ${node.displayName}; its security changes cannot be decided.`,
      'SECURITY_DIFF_FAILED'
    );
  }
  return node.securityDiff(allowance);
}

function logTable(rendered: string, log: (row: string) => void): void {
  for (const row of rendered.replace(/\n+$/, '').split('\n')) log(safeMsg`${row}`);
}

export const DIFF_FAIL_ON_VALUES = ['never', 'any-change', 'broadening', 'destructive'] as const;
export type DiffFailOn = (typeof DIFF_FAIL_ON_VALUES)[number];

export function parseFailOn(value: string, previous: DiffFailOn | undefined): DiffFailOn {
  if (previous !== undefined) {
    throw new InvalidArgumentError(`--fail-on can only be given once, got: ${previous}, ${value}`);
  }
  if (!(DIFF_FAIL_ON_VALUES as readonly string[]).includes(value)) {
    throw new InvalidArgumentError(`Allowed choices are ${DIFF_FAIL_ON_VALUES.join(', ')}.`);
  }
  return value as DiffFailOn;
}

export function resolveFailOn(options: { fail?: boolean; failOn?: DiffFailOn }): DiffFailOn {
  if (options.failOn !== undefined && options.fail !== undefined) {
    throw new CdkdError(
      options.fail
        ? '--fail cannot be used with --fail-on, use --fail-on=any-change instead of --fail'
        : '--no-fail cannot be used with --fail-on, use --fail-on=never instead of --no-fail',
      'INCOMPATIBLE_OPTIONS'
    );
  }
  if (options.failOn !== undefined) return options.failOn;
  return options.fail === true ? 'any-change' : 'never';
}

class DiffDetectedError extends CdkdError {
  readonly silent: boolean = true;

  constructor() {
    super('diff detected', 'DIFF_DETECTED');
    this.name = 'DiffDetectedError';
    Object.setPrototypeOf(this, DiffDetectedError.prototype);
  }
}

/**
 * Exit 3: 1 means a change was detected and 2 a partial failure that re-running resolves; a
 * refusal is neither.
 */
class DeployRefusalPreviewError extends CdkdError {
  readonly exitCode: number = 3;

  constructor(count: number) {
    super(
      `cdkd deploy would refuse to start: ${count} blocking condition(s) reported above.`,
      'DEPLOY_REFUSAL_PREVIEW'
    );
    this.name = 'DeployRefusalPreviewError';
    Object.setPrototypeOf(this, DeployRefusalPreviewError.prototype);
  }
}

async function diffCommand(
  stacks: string[],
  options: Parameters<typeof runDiff>[1] & { prefixUserSuppliedNames?: boolean }
): Promise<void> {
  const skipPrefix = resolveSkipPrefix({
    prefixUserSuppliedNames: options.prefixUserSuppliedNames === true,
    quiet: true,
  });
  return withSkipPrefix(skipPrefix, () => runDiff(stacks, options));
}

async function runDiff(
  stacks: string[],
  options: {
    app?: string;
    output: string;
    stateBucket?: string;
    statePrefix: string;
    stack?: string;
    all?: boolean;
    recursive?: boolean;
    fail?: boolean;
    failOn?: DiffFailOn;
    allowChange?: string[];
    securityOnly?: boolean;
    json?: boolean;
    region?: string;
    profile?: string;
    roleArn?: string;
    verbose: boolean;
    context?: string[];
    tags?: string[];
    lookups?: boolean;
    useCdkBootstrapAssets?: boolean;
    cfnFallback?: boolean;
    updatePolicy?: boolean;
    replaceResource?: string[];
  }
): Promise<void> {
  const failOn = resolveFailOn(options);
  const securityOnly = options.securityOnly === true;
  if (securityOnly && options.json === true) {
    throw new CdkdError(
      '--security-only cannot be used with --json: it prints the security tables only',
      'INCOMPATIBLE_OPTIONS'
    );
  }
  const logger = getLogger();
  warnDeprecatedReplacementFlags(options);
  const configured = resolveAllowChange(options.allowChange);
  const allowance = failOn !== 'never' && configured?.appliesTo(failOn) ? configured : undefined;
  if (securityOnly && allowance) {
    if (options.allowChange?.length) {
      throw new CdkdError(
        `--allow-change cannot be used with --security-only. Remove the rules for ${failOn} or omit --security-only.`,
        'INCOMPATIBLE_OPTIONS'
      );
    }
    logger.warn('"allowChange" in cdk.json is not applied to the diff with --security-only.');
  }
  const providerClasses = await loadProviderClasses();
  const stackTagsOverride = resolveStackTagsOverride(options.tags, (line) => logger.warn(line));

  if (options.json) {
    // --json wins over --verbose: debug output goes to stdout and would corrupt the payload.
    logger.setLevel('warn');
  } else if (options.verbose) {
    logger.setLevel('debug');
  }

  foldRegionOption(options);
  await applyRoleArnIfSet({ roleArn: options.roleArn, region: options.region });

  const app = resolveApp(options.app);
  if (!app) {
    throw new Error(
      'No app command specified. Use --app, set CDKD_APP env var, or add "app" to cdk.json'
    );
  }
  options.app = app;

  const effectiveRegion = await resolveEffectiveRegion(options);
  exportInferredRegionForSdk(effectiveRegion);
  const region = effectiveRegion.region;
  const stateBucket = await resolveStateBucketWithDefault(
    options.stateBucket,
    region,
    legacyStateBucketFallbackRegion(effectiveRegion)
  );

  logger.info('Calculating diff...');
  logger.debug('Options:', options);

  // Pass the region explicitly: the SDK's own chain never reads AWS_DEFAULT_REGION.
  const awsClients = new AwsClients({
    region: effectiveRegion.region,
    ...(options.profile && { profile: options.profile }),
  });
  setAwsClients(awsClients);
  let treeReader: StackTreeReader | undefined;

  try {
    logger.info(synthesisStatusMessage(app, 'Synthesizing CDK app...'));
    const synthesizer = new Synthesizer();
    const context = parseContextOptions(options.context);
    const synthOptions: SynthesisOptions = {
      app: options.app,
      output: options.output,
      ...(options.region && { region: options.region }),
      ...(options.profile && { profile: options.profile }),
      ...(Object.keys(context).length > 0 && { context }),
      ...(options.lookups !== undefined && { lookups: options.lookups }),
      stateBucket,
      ...(options.profile && { macroExpandS3ClientOpts: { profile: options.profile } }),
      deferMacroExpansion: true,
      failedLookupsCheckedByCaller: true,
    };
    const result = await synthesizer.synthesize(synthOptions);

    const { stacks: allStacks } = result;
    logger.info(`Found ${allStacks.length} stack(s) in assembly`);

    const stackPatterns = stacks.length > 0 ? stacks : options.stack ? [options.stack] : [];
    let targetStacks: typeof allStacks;

    if (allStacks.length === 0) {
      throw new Error(renderNoStackMatch(stackPatterns, allStacks));
    }

    if (options.all) {
      const { topLevel, inStages } = partitionTopLevel(allStacks);
      if (topLevel.length === 0) throw new Error(renderAllNoTopLevelStacks(inStages));
      if (inStages.length > 0) logger.info(renderAllLeftOutStageStacks(inStages));
      targetStacks = topLevel;
    } else if (stackPatterns.length > 0) {
      targetStacks = matchStacks(allStacks, stackPatterns, { dedupe: 'identity' });
    } else if (allStacks.length === 1) {
      targetStacks = allStacks;
    } else {
      throw new Error(
        `Multiple stacks found: ${allStacks.map(describeStack).join(', ')}. ` +
          `Specify stack name(s) or use --all (top-level stacks; '**' for every stack)`
      );
    }

    if (targetStacks.length === 0) {
      throw new Error(renderNoStackMatch(stackPatterns, allStacks));
    }
    refuseFailedLookups(targetStacks, allStacks, result.failedLookups);

    const replaceTargetIds = [...new Set(options.replaceResource ?? [])];
    let deployStacks = targetStacks;
    if (replaceTargetIds.length > 0) {
      const stateBackend = new S3StateBackend(
        awsClients.s3,
        { bucket: stateBucket, prefix: options.statePrefix },
        { region, ...(options.profile && { profile: options.profile }) }
      );
      const selection = await selectDeployStacks({
        selected: targetStacks,
        allStacks,
        stateBackend,
        regionFor: stackRegionResolver({
          effective: effectiveRegion,
          probe: stateBackend,
          // The tree reader resolves the same regions and announces them.
          logger: { info: () => undefined, debug: () => undefined },
          siblings: allStacks.filter((s) => !s.region).map((s) => s.stackName),
        }),
        cfnFallback: options.cfnFallback !== false,
        profile: options.profile,
        logger,
      });
      deployStacks = selection.stacks;
    }
    await synthesizer.expandMacrosForStacks(targetStacks, synthOptions);
    if (replaceTargetIds.length > 0) {
      const dependencies = deployStacks.filter((stack) => !targetStacks.includes(stack));
      if (dependencies.length > 0) {
        await synthesizer.expandMacrosForStacks(dependencies, synthOptions);
      }
      checkReplaceResourceOptions(options, deployStacks);
      for (const id of replaceTargetIds) {
        if (targetStacks.some((stack) => Object.hasOwn(stack.template.Resources ?? {}, id)))
          continue;
        const owner = deployStacks.find((stack) =>
          Object.hasOwn(stack.template.Resources ?? {}, id)
        );
        if (owner !== undefined) {
          logger.warn(
            safeMsg`--replace-resource ${id}: declared by ${owner.stackName}, a dependency stack the deploy includes unless -e is passed; diff that stack to preview its replacement.`
          );
        }
      }
    }

    treeReader = createStackTreeReader({
      targetStacks,
      allStacks,
      options,
      effectiveRegion,
      stateBucket,
      awsClients,
      providerClasses,
      stackTagsOverride,
      recursive:
        (options.recursive ?? false) ||
        failOn === 'destructive' ||
        failOn === 'broadening' ||
        securityOnly,
    });
    const trees: DiffTreeNode[] = [];
    const treeEnvs: string[] = [];
    for (const stackInfo of treeReader.ordered) {
      const { tree, env } = await treeReader.read(stackInfo);
      trees.push(tree);
      treeEnvs.push(env);
    }

    const hints = findRefactorHints(
      trees.flatMap((tree, i) =>
        tree.refactorSides === undefined
          ? []
          : [{ id: String(i), stackName: tree.stackName, env: treeEnvs[i]!, ...tree.refactorSides }]
      )
    );
    trees.forEach((tree, i) => {
      const forTree = hints.get(String(i));
      if (forTree === undefined) return;
      tree.refactorHints = forTree;
      tree.destructiveChanges = withMovedTo(tree.destructiveChanges, forTree);
    });

    let securityDifferences = 0;
    let securityBroadening = false;
    if (securityOnly) {
      for (const tree of trees) {
        const nodes = treeNodes(tree);
        for (const node of nodes) {
          for (const reason of node.blocking) {
            logger.error(safeMsg`Blocking (${node.displayName}): ${reason}`);
          }
        }
        const results = [];
        for (const node of nodes) results.push({ node, security: await securityDiffOf(node) });
        if (!results.some(({ security }) => security.broadening)) {
          logger.info(safeMsg`\n✓ No security-broadening changes for stack ${tree.displayName}`);
          continue;
        }
        securityBroadening = true;
        securityDifferences += results.filter(({ security }) => security.rendered !== '').length;
        logger.warn(
          'This deployment will make potentially sensitive changes according to your current security approval level.\nPlease confirm you intend to make the following modifications:\n'
        );
        for (const { node, security } of results) {
          logger.info(safeMsg`Stack ${node.displayName}`);
          if (security.rendered === '') {
            logger.info(
              'There were no security-related changes (limitations: https://github.com/aws/aws-cdk/issues/1299)'
            );
            continue;
          }
          logTable(security.rendered, (row) => logger.info(row));
        }
      }
    } else if (options.json) {
      process.stdout.write(`${stringifyJsonPayload(trees.map(diffTreeToJson))}\n`);
    } else {
      for (const tree of trees) {
        // Not treeHasChanges alone: a changeless node with blocking reasons must still be
        // rendered.
        if (!treeIsWorthRendering(tree)) {
          logger.info(`\n✓ No changes detected for stack ${tree.stackName}`);
          continue;
        }
        renderDiffTree(tree, true, (msg) => logger.info(msg));
      }
    }

    // The refusal check must precede --fail-on: "cannot deploy" outranks "something changed".
    const blockingCount = trees.reduce((n, tree) => n + countBlocking(tree), 0);
    if (blockingCount > 0) {
      throw new DeployRefusalPreviewError(blockingCount);
    }
    const checked =
      allowance && !securityOnly && failOn !== 'never'
        ? checkAllowedChanges(trees.flatMap(treeNodes), allowance, failOn, options)
        : undefined;
    if (
      failOn === 'any-change' &&
      (securityOnly
        ? securityDifferences > 0
        : checked
          ? [...checked].some(
              ([node, result]) =>
                result.hasResourceChanges || result.outputsUncertain || nodeHasOtherChanges(node)
            )
          : trees.some(treeHasChanges))
    ) {
      throw new DiffDetectedError();
    }
    if (failOn === 'destructive') {
      const destructive = checked
        ? [...checked].flatMap(([node, result]) => [
            ...withMovedTo(result.destructiveChanges, node.refactorHints),
            ...node.destructiveChanges.filter((change) => change.oldCopy === true),
          ])
        : trees.flatMap(treeDestructiveChanges);
      if (destructive.length > 0) {
        // logger.error keeps this on stderr; under --json stdout is the payload.
        const lines = destructive.map((change) => '  ' + formatDestructiveChange(change));
        logger.error(
          [
            safeMsg`\n❌  Found ${destructive.length} destructive change(s) (--fail-on=destructive):`,
            ...lines,
          ].join('\n')
        );
        throw new DiffDetectedError();
      }
    }
    if (failOn === 'broadening' && securityOnly) {
      if (securityBroadening) throw new DiffDetectedError();
    } else if (failOn === 'broadening') {
      let broadening = 0;
      for (const node of trees.flatMap(treeNodes)) {
        const security = await securityDiffOf(node);
        const remaining = allowance ? await securityDiffOf(node, allowance) : security;
        if (
          !options.json &&
          security.broadening &&
          (!remaining.broadening || security.rendered !== remaining.rendered)
        ) {
          logTable(security.rendered, (row) => logger.info(row));
        }
        if (!remaining.broadening) continue;
        broadening++;
        logger.error(
          safeMsg`\n❌  Stack ${node.displayName} broadens permissions (--fail-on=broadening):`
        );
        if (!security.broadening) {
          logger.error(PERMISSIONS_NO_LONGER_CANCEL);
        }
        logTable(remaining.rendered, (row) => logger.error(row));
      }
      if (broadening > 0) throw new DiffDetectedError();
    }
  } finally {
    treeReader?.destroy();
    awsClients.destroy();
  }
}

export function createDiffCommand(): Command {
  const cmd = new Command('diff')
    .description('Show difference between current state and desired state')
    .argument(
      '[stacks...]',
      "Stack name(s) to diff. Accepts CDK display paths (e.g. 'MyStage/Api') with wildcards ('MyStage/*', '**'), or exact physical CloudFormation names (e.g. 'MyStage-Api')."
    )
    .option('--all', "Diff every top-level stack (top-level only; Stage stacks: '**')", false)
    .option(
      '--recursive',
      'Recurse into each AWS::CloudFormation::Stack row and diff every nested-stack child against its own deployed state (DFS order). Default is non-recursive, matching cdk diff.',
      false
    )
    // No default on --fail: resolveFailOn must distinguish "not given" from --no-fail.
    .option(
      '--fail',
      'Exit with code 1 when any change is detected (matches cdk diff --fail). Alias for --fail-on=any-change.'
    )
    .option('--no-fail', 'Never exit with code 1 for a change. Alias for --fail-on=never.')
    .addOption(allowChangeOption())
    .addOption(
      new Option(
        '--fail-on <kind>',
        'Exit with code 1 when the diff contains the given kind of change: "any-change" fails on any difference, "broadening" only on changes that broaden IAM permissions or security-group rules, "destructive" only on changes that replace, delete or orphan a resource, "never" does not fail (default). "broadening" and "destructive" always check nested stacks (as --recursive); "any-change" does with --recursive. Cannot be used with --fail / --no-fail.'
      )
        // argParser must follow choices(): it replaces the parser choices installs and refuses a
        // repeated flag.
        .choices(DIFF_FAIL_ON_VALUES)
        .argParser(parseFailOn)
    )
    .option(
      '--security-only',
      'Only print the security changes (IAM and security-group) of each stack whose changes broaden permissions, and count only those stacks as differences for --fail-on (matches cdk diff --security-only). Checks nested stacks too. Cannot be used with --json.'
    )
    .option(
      '--json',
      'Output the diff as JSON (nested tree shape when combined with --recursive)',
      false
    )
    .addOption(useCdkBootstrapAssetsOption)
    .addOption(noCfnFallbackOption)
    .addOption(diffUpdatePolicyOptions[0]!)
    .addOption(diffUpdatePolicyOptions[1]!)
    .addOption(diffReplaceResourceOption)
    .addOption(diffPrefixUserSuppliedNamesOption)
    .action(withErrorHandling(diffCommand));

  [...commonOptions, ...appOptions, ...stateOptions, ...stackOptions, ...contextOptions].forEach(
    (opt) => cmd.addOption(opt)
  );

  cmd.addOption(stackTagsOption);
  cmd.addOption(regionOption);

  return cmd;
}
