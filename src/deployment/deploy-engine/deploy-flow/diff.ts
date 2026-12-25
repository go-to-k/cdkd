import { settleStackTagChildRuns } from '../../nested-stack-tags.js';
import { numberParameterText } from '../../scalar-coerce.js';
import { deploySecretCorpora } from '../coerce-resolved.js';
import { healLegacyLiteralSpellings } from '../legacy-literal-heal.js';
import { healZonelessDbInstanceRecords } from '../../zoneless-db-instance-heal.js';
import { healUnsentReferences } from '../../unsent-reference-heal.js';
import { settleEarlierInputs } from '../../earlier-masked-inputs.js';
import { standsForInheritedSecret } from '../../secret-redaction/nested-stack/reread.js';
import { healMovedCcIdentifiers } from '../../../provisioning/cloud-control/moved-identifier.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { readDbInstanceAvailabilityZone } from '../../../provisioning/providers/rds/live-zone.js';
import { freshNoEchoParametersWithDeclared, noEchoDiffComparison } from '../noecho.js';
import { diffLogMasker, redactParametersForDiff } from '../masking.js';
import {
  deployCalculatorMaskingSubFloorLines,
  subFloorDisplayTainted,
} from '../sub-floor-display.js';
import { makeCanonicalizePropertiesFn } from '../../../provisioning/canonicalize-properties.js';
import { recreateTargetIdsFor } from '../../recreate-target-promotion.js';
import { replaceResourceIdsFor } from '../../replace-resource-targets.js';
import { prefixRenameIdsForPlan } from '../../../cli/commands/prefix-migration-check.js';
import { crossStackOutputProvenanceSource } from '../../read-provenance-sources.js';
import type { CrossStackRead } from '../../intrinsic-resolver/context.js';
import { buildResolverContext, maskedInputSources } from '../resolver-context.js';
import { publicReferencesOf } from '../../masked-property-fingerprints.js';
import type { DeployEngine } from '../../deploy-engine.js';
import type { StackState } from '../../../types/state.js';
import type { PassedSecretMacsMember } from '../../noecho-value-macs.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { PhaseClock } from '../../../utils/phase-timings.js';

export async function calculateDeployDiff(
  engine: DeployEngine,
  {
    stackName,
    currentState,
    effectiveTemplate,
    parameterValues,
    conditions,
    clock,
    forcedNestedChildRuns,
  }: {
    stackName: string;
    currentState: StackState;
    effectiveTemplate: CloudFormationTemplate;
    parameterValues: Record<string, unknown>;
    conditions: Record<string, boolean>;
    clock: PhaseClock;
    forcedNestedChildRuns?: ReadonlySet<string> | undefined;
  }
) {
  await healLegacyLiteralSpellings(engine, currentState, effectiveTemplate);
  const diffParameters = redactParametersForDiff(engine.maskingDeps(), parameterValues);
  const diffResolverContext = buildResolverContext(
    engine.resolverContextDeps(),
    {
      template: effectiveTemplate,
      resources: currentState.resources,
      // The diff binds REDACTED parameters; provisioning and conditions need the real values
      // (redaction would flip Fn::Equals).
      parameters: diffParameters,
      conditions,
    },
    stackName
  );
  diffResolverContext.bestEffort = true;
  // Leave secret dynamic references unresolved: state stores the expression, so resolving would
  // diff forever and fetch plaintext.
  diffResolverContext.skipDynamicReferences = true;
  const crossStackReads = new Map<string, CrossStackRead>();
  diffResolverContext.crossStackReads = crossStackReads;
  const diffResolveFn = (value: unknown) => engine.resolver.resolve(value, diffResolverContext);
  await healZonelessDbInstanceRecords({
    resources: currentState.resources,
    template: effectiveTemplate,
    resolve: diffResolveFn,
    readLiveZone: (identifier) => readDbInstanceAvailabilityZone(identifier, engine.stackRegion),
    log: (line, level) => engine.logger[level](line),
  });
  const unsent = await healUnsentReferences({
    resources: currentState.resources,
    stateVersion: currentState.version,
    template: effectiveTemplate,
    parameters: diffParameters,
    conditions,
    resolve: diffResolveFn,
    compareProperties: (...args) => engine.diffCalculator.compareProperties(...args),
    isInheritedSecret: (token) => standsForInheritedSecret(engine.options.inheritedSecrets, token),
    inheritedProvenance: engine.options.inheritedReferenceProvenance,
    passedTexts: engine.options.passedHeldTexts?.references,
    region: engine.stackRegion,
    warn: (line) => engine.logger.warn(line),
  });
  for (const logicalId of healMovedCcIdentifiers(currentState.resources)) {
    engine.logger.debug(
      safeMsg`${logicalId}: its record now names the identifier its properties form`
    );
  }
  const maskedInputSourcesForDiff = maskedInputSources(
    engine.resolverContextDeps(),
    effectiveTemplate,
    currentState.resources,
    conditions,
    stackName
  );
  await settleEarlierInputs({
    resources: currentState.resources,
    template: effectiveTemplate,
    sources: maskedInputSourcesForDiff,
    ...(engine.noEchoRun.passedTextMacs && { textMacs: engine.noEchoRun.passedTextMacs }),
    warn: (line) => engine.logger.warn(line),
  });
  const maskedInputs = maskedInputSourcesForDiff && {
    sources: maskedInputSourcesForDiff,
    members: { conditions, lookUpAfterFailure: false },
    rebaselined: new Map<string, Record<string, string>>(),
    reportedKeys: unsent.reported,
    pendingNotes: engine.secretsRun.unrecordedReferences,
    spelledBackfills: new Map<string, Record<string, string>>(),
    ...(engine.options.dryRun !== true && {
      passedSecretBackfills: new Map<string, Record<string, PassedSecretMacsMember>>(),
    }),
    publicReferences: publicReferencesOf(diffResolverContext.recordedSecretValues, [
      diffResolverContext.recordedSecretValues,
      engine.secretsRun.fingerprintNoEchoValues,
      engine.options.inheritedSecrets,
    ]),
  };
  clock.lap('journal, parameters, conditions, DAG build');
  const subFloorTainted = subFloorDisplayTainted(
    effectiveTemplate,
    diffParameters,
    engine.options.inheritedSecrets
  );
  engine.secretsRun.subFloorTainted = subFloorTainted;
  const diffCalculator = deployCalculatorMaskingSubFloorLines(
    engine.diffCalculator,
    effectiveTemplate,
    subFloorTainted
  );
  const changes = await diffCalculator.calculateDiff(
    currentState,
    effectiveTemplate,
    diffResolveFn,
    makeCanonicalizePropertiesFn(engine.providerRegistry),
    engine.providerRegistry.getAllowedUnsupportedProperties?.(),
    freshNoEchoParametersWithDeclared(
      engine.noEchoRun.inheritedNoEchoParameters,
      effectiveTemplate
    ),
    diffLogMasker(
      engine.secretsRun,
      engine.maskingDeps(),
      diffResolverContext.recordedSecretValues,
      effectiveTemplate,
      parameterValues,
      currentState.resources
    ),
    forcedReplacementIds(
      recreateTargetIdsFor(engine.options.recreateTargets, stackName),
      replaceResourceIdsFor(engine.options.replaceResources, stackName)
    ),
    maskedInputs,
    engine.options.refusalRecovery,
    noEchoDiffComparison(
      engine.noEchoRun,
      engine.noEchoDeps(),
      currentState.resources,
      effectiveTemplate,
      conditions,
      parameterValues,
      stackName
    ),
    {
      ...(engine.options.inheritedReferenceProvenance && {
        inherited: engine.options.inheritedReferenceProvenance,
      }),
      crossStackOutputs: crossStackOutputProvenanceSource(
        crossStackReads,
        engine.recordedImports,
        engine.stateBackend
      ),
    },
    forcedNestedChildRuns,
    engine.options.updatePolicy === true,
    prefixRenameIdsForPlan(stackName, currentState),
    {
      secretCorpora: deploySecretCorpora(engine, diffResolverContext.recordedSecretValues),
      parameterText: numberParameterText(effectiveTemplate, engine.options.parameters),
      ...(engine.noEchoRun.noEchoConditions !== undefined && {
        conditions: engine.noEchoRun.noEchoConditions,
      }),
    }
  );
  const expectedChildTags = await settleStackTagChildRuns({
    changes,
    template: effectiveTemplate,
    stackTags: engine.options.stackTags,
    state: currentState,
    resolve: diffResolveFn,
    secrets: diffResolverContext.recordedSecretValues,
  });
  return {
    diffResolverContext,
    maskedInputs,
    changes,
    expectedChildTags,
  };
}

export function forcedReplacementIds(
  a: ReadonlySet<string> | undefined,
  b: ReadonlySet<string> | undefined
): ReadonlySet<string> | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return new Set([...a, ...b]);
}
