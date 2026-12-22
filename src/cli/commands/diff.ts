import { Command, InvalidArgumentError, Option } from 'commander';
import { findRefactorHints, withMovedTo } from '../../analyzer/refactor-hints.js';
import { checkAllowedChanges } from './diff-recursive/allow-change.js';
import { allowChangeOption, resolveAllowChange } from './allow-change.js';
import { nodeHasOtherChanges } from './diff-recursive/tree.js';
import { withPrintingSecrets } from '../../deployment/resource-secrets-scope.js';
import { orphanRecordsPrintingBag } from '../../deployment/secret-name-needles.js';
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
import { nullPrototypeRecord } from '../../utils/own-keys.js';
import { safeMsg, stringifyJsonPayload } from '../../utils/display-safe.js';
import {
  Synthesizer,
  synthesisStatusMessage,
  type SynthesisOptions,
} from '../../synthesis/synthesizer.js';
import { refuseFailedLookups } from '../../synthesis/failed-lookups.js';
import { S3StateBackend } from '../../state/s3-state-backend.js';
import type { LockRecoveryContext } from '../../state/lock-contention-message.js';
import { DiffCalculator } from '../../analyzer/diff-calculator.js';
import {
  createAssetRedirectResolver,
  createLazyAssetModeContext,
  rewriteTemplateAssetReferences,
} from '../../assets/asset-redirect.js';
import {
  createLegacyAssetParameterBinder,
  legacyAssetParameterNames,
} from '../../assets/legacy-synthesizer-assets.js';
import { setAwsClients, AwsClients, runWithStackAwsClients } from '../../utils/aws-clients.js';
import { applyRoleArnIfSet } from '../../utils/role-arn.js';
import {
  exportInferredRegionForSdk,
  foldRegionOption,
  legacyStateBucketFallbackRegion,
  resolveEffectiveRegion,
  stackRegionResolver,
} from '../region-options.js';
import {
  resolveApp,
  resolveSkipPrefix,
  resolveStateBucketWithDefault,
  resolveUpdatePolicy,
  resolveUseCdkBootstrapAssets,
} from '../config-loader.js';
import {
  matchStacks,
  describeStack,
  partitionTopLevel,
  renderAllLeftOutStageStacks,
  renderAllNoTopLevelStacks,
  renderNoStackMatch,
  stacksForDependency,
} from '../stack-matcher.js';
import { CrossStackPreview, orderProducersFirst } from '../../analyzer/cross-stack-preview.js';
import { markAppProducerTaint } from './diff-recursive/cross-stack-taint.js';
import { withReadOnceStateReads } from './diff-recursive/read-once-backend.js';
import { keptOldCopiesReaders } from './diff-recursive/kept-old-copies.js';
import { inferCrossStackDepsByStack } from '../../analyzer/cross-stack-deps.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../provisioning/register-providers.js';
import { ProviderRegistry } from '../../provisioning/provider-registry.js';
import { makeCanonicalizePropertiesFn } from '../../provisioning/canonicalize-properties.js';
import { planOrphanAdoption, makeSiblingClaimReader } from '../../deployment/orphan-adoption.js';
import { explicitNamePropertyFor, withSkipPrefix } from '../../provisioning/resource-name.js';
import { createReadOnlyAttributeHealerFactory } from '../../deployment/read-only-attribute-healer.js';
import { readDbInstanceAvailabilityZone } from '../../provisioning/providers/rds/live-zone.js';
import type { ResourceState, StackState } from '../../types/state.js';
import type { ChangeAllowance } from '../../analyzer/allow-change.js';
import { PERMISSIONS_NO_LONGER_CANCEL, type SecurityDiff } from '../../analyzer/security-diff.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import {
  buildDiffTree,
  diffTreeToJson,
  renderDiffTree,
  treeHasChanges,
  countBlocking,
  treeDestructiveChanges,
  treeIsWorthRendering,
  type DiffTreeNode,
} from './diff-recursive.js';
import { formatDestructiveChange } from '../../analyzer/destructive-changes.js';
import {
  checkReplaceResourceOptions,
  replaceResourcesForStack,
} from './deploy/replace-resource-checks.js';
import { withDependencyStacks } from './deploy/dependency-closure.js';
import { nestedTemplatesUnder, templatesMayWriteSsm } from './diff-recursive/run-written-ssm.js';
import { producerLookupOver } from '../../deployment/intrinsic-resolver/cdk-cross-account-ref.js';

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
  const stackRegionScopes = new Map<string, { clients: AwsClients; registry: ProviderRegistry }>();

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
    const deployStacks =
      replaceTargetIds.length > 0 ? withDependencyStacks(targetStacks, allStacks) : targetStacks;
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

    const stateConfig = {
      bucket: stateBucket,
      prefix: options.statePrefix,
    };
    const stateBackend = new S3StateBackend(awsClients.s3, stateConfig, {
      region,
      ...(options.profile && { profile: options.profile }),
    });
    const regionForStack = stackRegionResolver({
      effective: effectiveRegion,
      probe: stateBackend,
      logger,
      siblings: allStacks.filter((s) => !s.region).map((s) => s.stackName),
    });
    const diffCalculator = new DiffCalculator();
    const diffTreeBackend = withReadOnceStateReads(stateBackend);
    const refusalRecovery: LockRecoveryContext = {
      profile: options.profile,
      stateBucket,
      statePrefix: options.statePrefix,
    };
    const diffProviderRegistry = new ProviderRegistry();
    registerAllProviders(diffProviderRegistry, providerClasses);
    const canonicalizeProperties = makeCanonicalizePropertiesFn(diffProviderRegistry);

    // Provider reads must use the stack's region, or a same-named resource in another region
    // answers for it.
    const stackRegionScope = (
      scopeRegion: string
    ): { clients: AwsClients; registry: ProviderRegistry } => {
      let scope = stackRegionScopes.get(scopeRegion);
      if (scope === undefined) {
        const clients = new AwsClients({
          region: scopeRegion,
          ...(options.profile && { profile: options.profile }),
        });
        const registry = runWithStackAwsClients(clients, () => {
          const scoped = new ProviderRegistry();
          registerAllProviders(scoped, providerClasses);
          return scoped;
        });
        scope = { clients, registry };
        stackRegionScopes.set(scopeRegion, scope);
      }
      return scope;
    };

    const siblingClaims = new Map<string, Promise<ReadonlySet<string>>>();
    const previewOrphanAdoption = async (
      state: StackState,
      effectiveTemplate: CloudFormationTemplate,
      orphanStackName: string,
      orphanRegion: string
    ): Promise<{ adopted: Record<string, ResourceState>; refusals: string[] }> => {
      const { clients, registry } = stackRegionScope(orphanRegion);
      // The planner's log lines print record ids, so it must run under a printing bag.
      const outcome = await runWithStackAwsClients(clients, () =>
        withPrintingSecrets(orphanRecordsPrintingBag(state.orphans ?? []), () =>
          planOrphanAdoption({
            records: state.orphans ?? [],
            managedLogicalIds: new Set(Object.keys(state.resources ?? {})),
            template: effectiveTemplate,
            stackName: orphanStackName,
            region: orphanRegion,
            getProvider: (resourceType, provisionedBy) =>
              registry.getProviderFor({ resourceType, provisionedBy }).provider,
            nameProperties: (resourceType) => {
              const property = explicitNamePropertyFor(resourceType);
              return property ? [property] : [];
            },
            readSiblingClaims: () => {
              const key = JSON.stringify([orphanStackName, orphanRegion]);
              let read = siblingClaims.get(key);
              if (read === undefined) {
                read = makeSiblingClaimReader({
                  stateBackend,
                  selfStackName: orphanStackName,
                  selfRegion: orphanRegion,
                  logger,
                })();
                read.catch(() => siblingClaims.delete(key));
                siblingClaims.set(key, read);
              }
              return read;
            },
            logger,
            newScheme: state.stackInstanceId !== undefined,
          })
        )
      );
      // Notices are dropped on purpose: they would repeat on every diff.
      return { adopted: outcome.adopted, refusals: outcome.refusals };
    };
    const attributeHealerFor = createReadOnlyAttributeHealerFactory({
      getProvider: (resource, healRegion) =>
        stackRegionScope(healRegion).registry.getProviderFor({
          resourceType: resource.resourceType,
          properties: resource.properties,
          provisionedBy: resource.provisionedBy,
          previousProperties: resource.properties,
        }).provider,
      inRegion: (healRegion, fn) =>
        runWithStackAwsClients(stackRegionScope(healRegion).clients, fn),
    });
    const liveDbInstanceZoneReaderFor = (zoneRegion: string) => (identifier: string) =>
      runWithStackAwsClients(stackRegionScope(zoneRegion).clients, () =>
        readDbInstanceAvailabilityZone(identifier, zoneRegion)
      );
    const recursive =
      (options.recursive ?? false) ||
      failOn === 'destructive' ||
      failOn === 'broadening' ||
      securityOnly;

    const assetModeOptions = {
      stateBackend,
      stsRegion: region,
      ...(options.profile && { profile: options.profile }),
      useCdkBootstrapAssets: resolveUseCdkBootstrapAssets(options.useCdkBootstrapAssets),
      suppressLegacyNotice: true,
    };
    const assetModeContext = createLazyAssetModeContext(assetModeOptions);
    const resolveAssetRedirect = createAssetRedirectResolver(assetModeOptions, assetModeContext);
    const bindLegacyAssets = createLegacyAssetParameterBinder(assetModeContext);

    const trees: DiffTreeNode[] = [];
    const treeEnvs: string[] = [];
    const producerLookup = producerLookupOver(allStacks);
    const crossStackPreview = new CrossStackPreview();
    markAppProducerTaint(crossStackPreview, allStacks);
    const inferredProducers = inferCrossStackDepsByStack(targetStacks);
    targetStacks = orderProducersFirst(targetStacks, (stack) => [
      ...stack.dependencyNames.flatMap((name) => stacksForDependency(name, stack, targetStacks)),
      ...(inferredProducers.get(stack) ?? []),
    ]);
    const sharedNames = new Set(
      targetStacks.map((s) => s.stackName).filter((name, i, names) => names.indexOf(name) !== i)
    );
    const keptFor = keptOldCopiesReaders(diffTreeBackend, targetStacks, allStacks, regionForStack);
    for (const stackInfo of targetStacks) {
      const shownName = sharedNames.has(stackInfo.stackName)
        ? describeStack(stackInfo)
        : stackInfo.stackName;
      logger.info(`\nCalculating diff for stack: ${shownName}`);
      const stackRegion = await regionForStack(stackInfo.stackName, stackInfo.region);
      const assetRedirect = await resolveAssetRedirect(stackInfo.assetManifestPath, stackRegion);
      let deployBoundParameters: ReadonlySet<string> | undefined;
      try {
        await bindLegacyAssets(stackInfo, stackRegion);
      } catch (error) {
        deployBoundParameters = legacyAssetParameterNames(stackInfo);
        logger.warn(
          safeMsg`Could not bind the LegacyStackSynthesizer asset parameters of stack ${stackInfo.stackName}, ` +
            safeMsg`so values built from them show as unresolved: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      if (assetRedirect) {
        const rewritten = rewriteTemplateAssetReferences(stackInfo.template, assetRedirect);
        logger.debug(
          `Rewrote ${rewritten} asset reference(s) to cdkd asset storage in template of ` +
            `stack ${stackInfo.stackName}`
        );
      }
      const stackTags = stackTagsOverride ?? stackInfo.tags;
      const replaceResources = replaceResourcesForStack(
        options.replaceResource,
        stackInfo.stackName,
        stackInfo.template
      );
      trees.push(
        await buildDiffTree({
          stackName: stackInfo.stackName,
          displayName: shownName,
          region: stackRegion,
          template: stackInfo.template,
          ...(stackTags !== undefined && { stackTags }),
          // Keep the null prototype: a row named `toString` or `valueOf` must not read an
          // inherited member.
          nestedTemplates: stackInfo.nestedTemplates ?? nullPrototypeRecord<string>(),
          recursive,
          stateBackend: diffTreeBackend,
          diffCalculator,
          canonicalizeProperties,
          ccRouteUnavailableReason: (resourceType) =>
            diffProviderRegistry.ccRouteUnavailableReason(resourceType),
          createRouteOf: (input) => diffProviderRegistry.getProviderFor(input),
          preflight: {
            registry: diffProviderRegistry,
            ...(stackRegion !== region && {
              inStackRegion: (run) =>
                runWithStackAwsClients(stackRegionScope(stackRegion).clients, run),
            }),
          },
          ...(assetRedirect && { assetRedirect }),
          mayWriteSsm: templatesMayWriteSsm(() =>
            targetStacks
              .filter((stack) => stack !== stackInfo)
              .flatMap((stack) => [
                stack.template,
                ...nestedTemplatesUnder(stack.nestedTemplates ?? {}),
              ])
          ),
          ...(deployBoundParameters && { parentUnresolvedParameters: deployBoundParameters }),
          ...(options.cfnFallback === false && { cfnFallback: false }),
          ...(resolveUpdatePolicy(options.updatePolicy) === true && { updatePolicy: true }),
          ...(replaceResources && { replaceResources: replaceResources.logicalIds }),
          producerLookup,
          crossStackPreview,
          ...(stackInfo.account && { consumerAccount: stackInfo.account }),
          previewOrphanAdoption,
          attributeHealerFor,
          liveDbInstanceZoneReaderFor,
          isNestedChild: false,
          refusalRecovery,
          keptOldCopiesFor: keptFor(stackInfo.stackName, stackRegion),
        })
      );
      treeEnvs.push(`${stackInfo.account ?? ''}/${stackRegion}`);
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
    for (const { clients } of stackRegionScopes.values()) clients.destroy();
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
