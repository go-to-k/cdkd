import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { warnOfRefusal } from '../../../utils/log-warning-sink.js';
import { withPrintingSecrets } from '../../../deployment/resource-secrets-scope.js';
import { orphanRecordsPrintingBag } from '../../../deployment/secret-name-needles.js';
import { getLogger } from '../../../utils/logger.js';
import { nullPrototypeRecord } from '../../../utils/own-keys.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import { DiffCalculator } from '../../../analyzer/diff-calculator.js';
import {
  createAssetRedirectResolver,
  createLazyAssetModeContext,
  rewriteTemplateAssetReferences,
} from '../../../assets/asset-redirect.js';
import {
  createLegacyAssetParameterBinder,
  legacyAssetParameterNames,
} from '../../../assets/legacy-synthesizer-assets.js';
import { AwsClients, runWithStackAwsClients } from '../../../utils/aws-clients.js';
import { stackRegionResolver } from '../../region-options.js';
import { resolveUpdatePolicy, resolveUseCdkBootstrapAssets } from '../../config-loader.js';
import { describeStack, declaredDependencies } from '../../stack-matcher.js';
import {
  mergeSsmWrites,
  NO_SSM_WRITES,
  type SsmWrites,
  ssmWritesAcross,
} from '../../../analyzer/run-ssm-writes.js';
import { CrossStackPreview, orderProducersFirst } from '../../../analyzer/cross-stack-preview.js';
import { markAppProducerTaint } from './cross-stack-taint.js';
import { withReadOnceStateScan } from './read-once-backend.js';
import { keptOldCopiesReaders } from './kept-old-copies.js';
import { inferCrossStackDepsByStack } from '../../../analyzer/cross-stack-deps.js';
import { registerAllProviders } from '../../../provisioning/register-providers.js';
import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import { makeCanonicalizePropertiesFn } from '../../../provisioning/canonicalize-properties.js';
import { planOrphanAdoption, makeSiblingClaimReader } from '../../../deployment/orphan-adoption.js';
import { explicitNamePropertyFor } from '../../../provisioning/resource-name.js';
import { createReadOnlyAttributeHealerFactory } from '../../../deployment/read-only-attribute-healer.js';
import { readDbInstanceAvailabilityZone } from '../../../provisioning/providers/rds/live-zone.js';
import type { ResourceState, StackState } from '../../../types/state.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { buildDiffTree, type DiffTreeNode } from '../diff-recursive.js';
import { replaceResourcesForStack } from '../deploy/replace-resource-checks.js';
import { otherStacksMayWriteSsm } from './run-written-ssm.js';
import { producerLookupOver } from '../../../deployment/intrinsic-resolver/cdk-cross-account-ref.js';
import type { AssemblyStack } from '../../../synthesis/assembly-reader.js';
import type { EffectiveRegion } from '../../region-options.js';
import type { ProviderClasses } from '../../../provisioning/register-providers.js';
import { unsettledSuspectReader } from './unsettled-suspects.js';

export interface StackTreeOptions {
  region?: string;
  profile?: string;
  statePrefix: string;
  cfnFallback?: boolean;
  updatePolicy?: boolean;
  useCdkBootstrapAssets?: boolean;
  replaceResource?: string[];
  exclusively?: boolean;
}

export interface StackTreeReader {
  /** Read the trees in this order: a consumer previews what its producers' deploys change. */
  ordered: AssemblyStack[];
  shownName: (stack: AssemblyStack) => string;
  regionOf: (stack: AssemblyStack) => Promise<string>;
  read: (stack: AssemblyStack) => Promise<{ tree: DiffTreeNode; env: string }>;
  destroy: () => void;
}

export function createStackTreeReader(args: {
  targetStacks: AssemblyStack[];
  allStacks: AssemblyStack[];
  options: StackTreeOptions;
  effectiveRegion: EffectiveRegion;
  stateBucket: string;
  awsClients: AwsClients;
  providerClasses: ProviderClasses;
  stackTagsOverride?: Record<string, string> | undefined;
  recursive: boolean;
  announce?: boolean;
  withoutFlags?: boolean;
}): StackTreeReader {
  const {
    targetStacks,
    allStacks,
    options,
    effectiveRegion,
    stateBucket,
    awsClients,
    providerClasses,
    stackTagsOverride,
    recursive,
  } = args;
  const logger = getLogger();
  const region = effectiveRegion.region;
  const stackRegionScopes = new Map<string, { clients: AwsClients; registry: ProviderRegistry }>();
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
  const diffTreeBackend = withReadOnceStateScan(stateBackend);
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
    inRegion: (healRegion, fn) => runWithStackAwsClients(stackRegionScope(healRegion).clients, fn),
  });
  const readUnsettledSuspects = unsettledSuspectReader({
    registryFor: (suspectRegion) => stackRegionScope(suspectRegion).registry,
    inRegion: (suspectRegion, read) =>
      runWithStackAwsClients(stackRegionScope(suspectRegion).clients, read),
    stateBackend,
    logger,
  });
  const liveDbInstanceZoneReaderFor = (zoneRegion: string) => (identifier: string) =>
    runWithStackAwsClients(stackRegionScope(zoneRegion).clients, () =>
      readDbInstanceAvailabilityZone(identifier, zoneRegion)
    );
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

  const producerLookup = producerLookupOver(allStacks);
  const crossStackPreview = new CrossStackPreview();
  markAppProducerTaint(crossStackPreview, allStacks);
  const inferredProducers = inferCrossStackDepsByStack(targetStacks, {
    declared: (stack) => declaredDependencies(stack, targetStacks),
  });
  const producersOf = (stack: AssemblyStack): AssemblyStack[] => [
    ...declaredDependencies(stack, targetStacks),
    ...(inferredProducers.get(stack) ?? []),
  ];
  const ordered = orderProducersFirst(targetStacks, producersOf);
  const ssmWritesOf = new Map<AssemblyStack, SsmWrites>();
  const producersOfAny = new Set(ordered.flatMap(producersOf));
  // Only a producer: the deploy runs any other stack at the same time as the reader.
  const deployedBefore = (stack: AssemblyStack): AssemblyStack[] => {
    const producers = new Set<AssemblyStack>();
    const pending = [...producersOf(stack)];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      if (next === stack || producers.has(next)) continue;
      producers.add(next);
      pending.push(...producersOf(next));
    }
    return ordered.filter((one) => producers.has(one));
  };
  const ssmWritesBefore = (stack: AssemblyStack): SsmWrites =>
    mergeSsmWrites(
      deployedBefore(stack).map((one) =>
        ssmWritesAcross(ssmWritesOf.get(one) ?? NO_SSM_WRITES, one.account, stack.account)
      )
    );
  const sharedNames = new Set(
    ordered.map((s) => s.stackName).filter((name, i, names) => names.indexOf(name) !== i)
  );
  // `targetStacks` is the whole run: the caller already added what the deploy adds.
  const keptFor = keptOldCopiesReaders(diffTreeBackend, ordered, ordered, regionForStack);
  const mayWriteSsmBefore = otherStacksMayWriteSsm(ordered, ordered);

  const shownNameOf = (stack: AssemblyStack): string =>
    sharedNames.has(stack.stackName) ? describeStack(stack) : stack.stackName;
  const read: StackTreeReader['read'] = async (stackInfo) => {
    const shownName = shownNameOf(stackInfo);
    if (args.announce !== false) logger.info(safeMsg`\nCalculating diff for stack: ${shownName}`);
    const stackRegion = await regionForStack(stackInfo.stackName, stackInfo.region);
    const assetRedirect = await resolveAssetRedirect(stackInfo.assetManifestPath, stackRegion);
    let deployBoundParameters: ReadonlySet<string> | undefined;
    try {
      await bindLegacyAssets(stackInfo, stackRegion);
    } catch (error) {
      deployBoundParameters = legacyAssetParameterNames(stackInfo);
      warnOfRefusal(
        logger,
        stackInfo.stackName,
        safeMsg`Could not bind the LegacyStackSynthesizer asset parameters of stack ${stackInfo.stackName}, ` +
          safeMsg`so values built from them show as unresolved: ${describeAwsFailure(error).detail}`
      );
    }
    if (assetRedirect) {
      const rewritten = rewriteTemplateAssetReferences(stackInfo.template, assetRedirect);
      logger.debug(
        safeMsg`Rewrote ${rewritten} asset reference(s) to cdkd asset storage in template of ` +
          safeMsg`stack ${stackInfo.stackName}`
      );
    }
    const stackTags = stackTagsOverride ?? stackInfo.tags;
    const replaceResources = replaceResourcesForStack(
      options.replaceResource,
      stackInfo.stackName,
      stackInfo.template
    );
    const tree = await buildDiffTree({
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
        ...(args.withoutFlags === true && { withoutFlags: true }),
        ...(stackRegion !== region && {
          inStackRegion: (run) =>
            runWithStackAwsClients(stackRegionScope(stackRegion).clients, run),
        }),
      },
      ...(assetRedirect && { assetRedirect }),
      mayWriteSsm: mayWriteSsmBefore(stackInfo),
      ssmWritesBefore: ssmWritesBefore(stackInfo),
      ...(producersOfAny.has(stackInfo) && {
        onSsmWrites: (writes: SsmWrites) => ssmWritesOf.set(stackInfo, writes),
      }),
      ...(deployBoundParameters && { parentUnresolvedParameters: deployBoundParameters }),
      ...(options.cfnFallback === false && { cfnFallback: false }),
      ...(resolveUpdatePolicy(options.updatePolicy) === true && { updatePolicy: true }),
      ...(replaceResources && { replaceResources: replaceResources.logicalIds }),
      producerLookup,
      crossStackPreview: crossStackPreview.seenAfter(
        await Promise.all(
          deployedBefore(stackInfo).map(async (one) => ({
            region: await regionForStack(one.stackName, one.region),
            stackName: one.stackName,
          }))
        )
      ),
      ...(stackInfo.account && { consumerAccount: stackInfo.account }),
      previewOrphanAdoption,
      attributeHealerFor,
      liveDbInstanceZoneReaderFor,
      readUnsettledSuspects,
      isNestedChild: false,
      refusalRecovery,
      keptOldCopiesFor: keptFor(stackInfo.stackName, stackRegion),
    });
    return { tree, env: `${stackInfo.account ?? ''}/${stackRegion}` };
  };
  return {
    ordered,
    shownName: shownNameOf,
    regionOf: (stack) => regionForStack(stack.stackName, stack.region),
    read,
    destroy: () => {
      for (const { clients } of stackRegionScopes.values()) clients.destroy();
    },
  };
}
