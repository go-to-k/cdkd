import { clearCreatedReport } from '../../provisioning/created-resource-sink.js';
import { coerceResolvedProperties } from './coerce-resolved.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import {
  currentNameGeneration,
  getCurrentStackInstanceId,
} from '../../provisioning/resource-name.js';
import { nameGenerationField } from '../../state/name-generation.js';
import { recoveryCommandFlags } from '../../state/lock-contention-message.js';
import { isInterruptedWaitError } from '../../provisioning/interrupt-watch.js';
import { GeneratedNameMismatchError } from '../generated-name-guard.js';
import type { DeployEngine } from '../deploy-engine.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import type { ProvisionCounts, ResourceOutcomeSignal } from '../deploy-engine.js';
import type { ProvisionedBy } from '../../provisioning/provider-registry.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../types/state.js';
import { customResourceStackIdFor } from './custom-resource-stack-id.js';
import { customResourceStackIdField } from '../../provisioning/custom-resource-stack-id.js';
import { customResourcePayloadLeaves } from './custom-resource-payload-leaves.js';
import { resumeAbandonedCreate } from './resume-abandoned-create.js';
import {
  acceptedCreateOnlyDropsField,
  auditResolvedAssetReferences,
  extractAllDependencies,
  extractTemplateAttributes,
  propertiesToRecord,
  secretNamedAttributesField,
} from './record-shape.js';
import { preparePropertiesForCcApi } from './routing.js';
import {
  noteSecretNamedRecord,
  refuseRedactedAttributeReads,
  registerNoEchoAttributes,
  secretNameBagFor,
} from './masking.js';
import { buildObservedCaptureSiblings, ownWriteSentOf } from './observed-capture.js';
import { displayAwsMessage, displaySafe, safeMsg } from '../../utils/display-safe.js';
import { CdkdError } from '../../utils/error-handler.js';
import { getLiveRenderer } from '../../utils/live-renderer.js';
import { awaitPendingLambdaFunctionsReferencedBy } from '../../provisioning/lambda-pending-functions.js';
import {
  cdkdRemedy,
  pasteableCommand,
  quotedOrDescribed,
  proseQuoted,
} from '../../utils/pasteable-command.js';
import { formatResourceLine } from '../../utils/resource-line.js';
import { getAccountInfo } from '../intrinsic-function-resolver.js';
import {
  createNameQuestion,
  maskRewrittenSentName,
  probeErrorMeansNameHeld,
  createLookupArn,
  probeFoundSameId,
} from '../replacement-name-holder.js';
import { withCurrentResourceSecrets } from '../resource-secrets-scope.js';
import { withLicensedNameHolder } from '../../provisioning/licensed-name-holder.js';
import { markNonRetryable, markRedactedCause } from '../retryable-errors.js';
import { markRefusedBeforeApplying } from '../prior-attempt-scope.js';
import {
  type RecordedSecretValues,
  createSecretMasker,
  maskSecretsInText,
  recordNestedStackParameterExpressions,
  recordPassedNoEchoParameters,
} from '../secret-redaction.js';
import {
  classifyPassedParameters,
  inputFingerprinter,
  maskedInputFingerprintsFor,
  maskedReferenceFingerprintsFor,
  possiblyMaskedKeys,
  publicReferencesOf,
  recordPassedParameterClasses,
} from '../masked-property-fingerprints.js';
import {
  buildResolverContext,
  maskedInputSources,
  printNestedStackReadsOnly,
} from './resolver-context.js';
import {
  establishNoEchoEchoFidelity,
  noEchoAttributeOverridesFor,
  noEchoPositionSources,
} from './noecho.js';
import {
  noEchoMacCover,
  noEchoMacInputBindingsFor,
  passedSecretMacEntriesFor,
} from './noecho-macs.js';
import { baselinePendingField } from '../observed-capture-missed.js';
import { ownStateRecordHolding, ownStateRecordRemedy } from '../own-name-holder.js';

/** The `CREATE` arm of `provisionResourceBody` (`deployment/deploy-engine/provision.ts`, #4200 phase 3a). */
export async function provisionCreate(
  engine: DeployEngine,
  logicalId: string,
  change: ResourceChange,
  stateResources: Record<string, ResourceState>,
  stackName: string,
  template?: CloudFormationTemplate,
  parameterValues?: Record<string, unknown>,
  conditions?: Record<string, boolean>,
  counts?: ProvisionCounts,
  progress?: { current: number; total: number }
): Promise<ResourceOutcomeSignal | void> {
  const resourceType = change.resourceType;
  const renderer = getLiveRenderer();
  const desiredProps = change.desiredProperties || {};

  // Resolve intrinsic functions in properties
  const context = buildResolverContext(
    engine.resolverContextDeps(),
    {
      template: template!,
      resources: stateResources,
      ...(parameterValues && { parameters: parameterValues }),
      ...(conditions && { conditions }),
      // ONE OF THE TWO SITES THAT OPT IN. The bag's presence is what lets
      // the resolver skip a masked `Ref` state key, and this arm calls
      // `refuseRedactedAttributeReads` below — the reader that makes the
      // skip safe. See the field's doc on `buildResolverContext`.
      redactedAttributeReads: [],
    },
    stackName
  );

  // Store the secrets substituted during THIS resource's resolution so the
  // save choke point (and the async observed-capture drain) redact this
  // record only with its own secrets (GHSA fix — see perResourceSecrets).
  //
  // Issue #2038 review: registered BEFORE `resolve`, not after. The
  // resolver MUTATES `context.recordedSecretValues` in place, so the map
  // this line publishes is the very one the resolution fills — but a
  // throw from INSIDE `resolve()`, after a secret was already
  // substituted, used to reach the catch in this method with NO entry for
  // this resource, so the error line, the durable event and the
  // `ProvisioningError` cause all masked against an EMPTY bag. No
  // resolver throw is known to inline a resolved value, so this closes a
  // WINDOW rather than a demonstrated leak. The hoist cannot expose a
  // STALE bag: the map is keyed by logical id, `deploy()` resets it per
  // run, and each logical id is provisioned once — so this key has no
  // prior entry and the only thing another reader can observe earlier is
  // this resource's own map, empty, which every masking site treats
  // identically to an absent entry.
  if (context.recordedSecretValues) {
    engine.secretsRun.perResourceSecrets.set(logicalId, context.recordedSecretValues);
  }
  // go-to-k/cdkd#4043 §3.3: what a HELD producer's declared `NoEcho`
  // attributes serve this resolution, read back from AWS (never persisted).
  const noEchoOverrides = await noEchoAttributeOverridesFor(
    engine.noEchoRun,
    engine.noEchoDeps(),
    desiredProps,
    stateResources,
    stackName
  );
  if (noEchoOverrides !== undefined) context.noEchoAttributeOverrides = noEchoOverrides;
  printNestedStackReadsOnly(context, resourceType, secretNameBagFor(engine.secretsRun, logicalId));
  // go-to-k/cdkd#7896: in the schema's scalar types, as CloudFormation sends them.
  const resolvedProps = await coerceResolvedProperties(
    engine,
    logicalId,
    resourceType,
    (await engine.resolver.resolve(desiredProps, context)) as Record<string, unknown>,
    context.recordedSecretValues,
    { template, desiredProps }
  );
  // go-to-k/cdkd#3869: the name this deploy resolved, registered before the
  // provider creates (and prints) it; there is no physical id yet.
  noteSecretNamedRecord(engine.secretsRun, logicalId, { resourceType, properties: resolvedProps });
  // Issue #2274: before ANY of the resolved bag reaches a provider, refuse
  // if the resolution had to serve an attribute a previous deploy
  // redacted. See the helper — the value would be the literal `***`.
  refuseRedactedAttributeReads(logicalId, resourceType, context);
  // Capture the UNRESOLVED bag as the redaction position source (#1904).
  engine.secretsRun.perResourceTemplateProps.set(logicalId, desiredProps);
  // go-to-k/cdkd#4543: the input fingerprint of each property the save may
  // record as the mask, resolved against this deploy's state.
  const fingerprintSources =
    template &&
    maskedInputSources(
      engine.resolverContextDeps(),
      template,
      stateResources,
      conditions,
      stackName
    );
  // go-to-k/cdkd#6209: the keys whose MAC entry the save may bind to their
  // inputs, walked once with the fingerprints below.
  const macCover = noEchoMacCover(engine, desiredProps, () =>
    noEchoPositionSources(engine.noEchoRun, stateResources, template, conditions)
  );
  const fingerprinter =
    fingerprintSources &&
    inputFingerprinter(desiredProps, fingerprintSources, (key) => macCover.get(key));
  if (fingerprinter !== undefined) {
    const corpora = [
      context.recordedSecretValues,
      engine.secretsRun.fingerprintNoEchoValues,
      engine.options.inheritedSecrets,
    ];
    const keys = possiblyMaskedKeys(resolvedProps, corpora);
    engine.secretsRun.perResourceInputFingerprints.set(
      logicalId,
      await maskedInputFingerprintsFor(keys, fingerprinter)
    );
    // go-to-k/cdkd#7050: and each key's public `ssm` values, hashed.
    engine.secretsRun.perResourceReferenceFingerprints.set(
      logicalId,
      await maskedReferenceFingerprintsFor(
        keys,
        desiredProps,
        publicReferencesOf(context.recordedSecretValues, corpora),
        fingerprinter
      )
    );
  }
  // go-to-k/cdkd#6209: what the save binds this create's NoEcho value MACs to.
  await noEchoMacInputBindingsFor(
    engine,
    logicalId,
    macCover,
    fingerprinter,
    engine.secretsRun.perResourceInputFingerprints.get(logicalId)
  );
  // go-to-k/cdkd#7050: and the passed-secret MACs of each key it may record masked.
  await passedSecretMacEntriesFor(
    engine,
    logicalId,
    fingerprinter,
    engine.secretsRun.perResourceInputFingerprints.get(logicalId)
  );
  engine.secretsRun.perResourceResolvedType.set(logicalId, resourceType);
  // Named so the provider call below can bind the SAME bag into its
  // masker (issue #1932 item 3), mirroring `updateSecrets` on the UPDATE
  // path. `?? new Map()` rather than a conditional: `buildResolverContext`
  // always sets the field, so the fallback is unreachable in practice,
  // but a masker bound to a real map is what keeps the provider call
  // shape identical on both paths.
  const createSecrets = context.recordedSecretValues ?? new Map<string, string>();
  // go-to-k/cdkd#4543: for a nested-stack row, how each value it passes may
  // enter the child's input fingerprints, read off THIS (the parent's)
  // template, recorded on the bag the provider call is bound to, where the
  // child engine reads it.
  // go-to-k/cdkd#4043 (review round 9): and which of them carry a `NoEcho`
  // value, so the child positions them as `NoEcho` parameters.
  if (resourceType === 'AWS::CloudFormation::Stack') {
    recordPassedNoEchoParameters(
      createSecrets,
      desiredProps['Parameters'],
      noEchoPositionSources(engine.noEchoRun, stateResources)
    );
  }
  if (fingerprintSources !== undefined && resourceType === 'AWS::CloudFormation::Stack') {
    recordPassedParameterClasses(
      createSecrets,
      await classifyPassedParameters(desiredProps['Parameters'], fingerprintSources)
    );
  }
  // Issue #2291: for an `AWS::CloudFormation::Stack` row, remember which
  // `{{resolve:...}}` expression each `Parameters` entry was resolved
  // FROM, keyed by the child's parameter NAME. The bag above is keyed by
  // PLAINTEXT, so two parameters resolving to one value have already
  // collapsed there — the parent's own template is the only uncollapsed
  // source left, and this is the last point at which both it and the
  // resolved values are in hand. `withCurrentResourceSecrets` binds THIS
  // bag around the provider call below, so the child engine reads the
  // associations off the same object. No-op for every other type.
  recordNestedStackParameterExpressions(createSecrets, resourceType, resolvedProps, desiredProps);

  auditResolvedAssetReferences(engine.options, logicalId, resourceType, resolvedProps);

  // #1198: snapshot the attempted (resolved) properties so a failed
  // CREATE can be journaled with what it tried to apply.
  engine.attemptedResolvedProps.set(logicalId, resolvedProps);

  // #614 routing: consult the registry with the resolved properties.
  // If the SDK provider would leave a top-level key unwritten (and the
  // user has not overridden it via `--allow-unsupported-properties`),
  // we auto-route via Cloud Control API. The chosen `provisionedBy`
  // is persisted on state so the next update / delete uses the
  // same layer.
  const createDecision = engine.providerRegistry.getProviderFor({
    resourceType,
    properties: resolvedProps,
  });
  const createProvider = createDecision.provider;
  const createProps =
    createDecision.provisionedBy === 'cc-api'
      ? preparePropertiesForCcApi(engine.providerRegistry, resourceType, resolvedProps, logicalId)
      : resolvedProps;
  // go-to-k/cdkd#6309: a custom resource's `Fn::GetAtt`-served values, sent
  // with their JSON type and recorded for its later `Update` / `Delete`.
  const typedPayloadLeaves = customResourcePayloadLeaves(
    resourceType,
    desiredProps,
    resolvedProps,
    template,
    conditions,
    stateResources
  );
  // go-to-k/cdkd#7400: a custom resource's request StackId, sent and recorded.
  const customResourceStackId = await customResourceStackIdFor(engine, resourceType, stackName);

  // go-to-k/cdkd#3252: an earlier run's CREATE of this logical id that cdkd
  // stopped waiting for, and that completed in AWS, is TAKEN OVER instead of
  // creating another. Before the name refusals below, which would refuse the
  // very resource that create made.
  const resumed = await resumeAbandonedCreate(engine, {
    logicalId,
    resourceType,
    stackName,
    resolvedProps,
    createProps,
    createProvider,
    createdVia: createDecision.provisionedBy,
    maskSecrets: createSecretMasker(createSecrets),
  });
  let result: Awaited<ReturnType<typeof createProvider.create>>;
  if (resumed !== undefined) {
    engine.generatedNameGuard?.noteSent(logicalId);
    result = resumed;
  } else {
    // go-to-k/cdkd#4705: likewise a resource already holding the name cdkd
    // GENERATES for it, unless this stack's own evidence names that resource.
    const licensedHolder = await refuseUnlicensedGeneratedName(engine, {
      logicalId,
      resourceType,
      stackName,
      createdVia: createDecision.provisionedBy,
      resolvedProps,
    });

    // go-to-k/cdkd#4180: a create that hands back or overwrites a resource
    // already holding its explicit name must not run onto one.
    await refuseTakenCreateName(engine, {
      logicalId,
      resourceType,
      stackName,
      createProvider,
      createdVia: createDecision.provisionedBy,
      createProps,
      secrets: createSecrets,
      stateResources,
    });

    // go-to-k/cdkd#7376: a Lambda function this deploy left Pending that the
    // bag names, for a type not measured to accept a Pending function.
    await awaitPendingLambdaFunctionsReferencedBy(logicalId, resourceType, resolvedProps);
    // go-to-k/cdkd#4705: which intents the deploy's end keeps (a create sent
    // whose outcome is unknown) and drops (not sent, returned, or rejected).
    engine.generatedNameGuard?.noteSent(logicalId);
    try {
      result = await engine.withRetry(
        () =>
          // Issue #1903: the SAME bag, bound to this call's async chain so
          // `NestedStackProvider` can seed it into the child engine it
          // builds. Inside the retry arrow, so every attempt is scoped.
          withCurrentResourceSecrets(createSecrets, () =>
            withLicensedNameHolder(licensedHolder, () =>
              createProvider.create(logicalId, resourceType, createProps, {
                // Issue #1932 item 3. The bag handed to the provider is RESOLVED,
                // so a `{{resolve:secretsmanager:...}}` property is plaintext by
                // now; a provider that echoes one into its own warn is outside
                // both existing masking boundaries (this engine's error/reason
                // text and the resolver's debug line). Give it the capability
                // rather than the bag — see `SecretMaskingContext`.
                maskSecrets: createSecretMasker(createSecrets),
                // go-to-k/cdkd#6309: which values keep their JSON type.
                ...(typedPayloadLeaves !== undefined && { typedPayloadLeaves }),
                ...(customResourceStackId !== undefined && { customResourceStackId }),
              })
            )
          ),
        logicalId,
        undefined,
        undefined,
        createProvider,
        undefined,
        // go-to-k/cdkd#7141: an idempotent create replays a socket reset.
        resourceType
      );
    } catch (error) {
      // go-to-k/cdkd#4705: a create rejected outright made nothing, so its
      // intent is dropped at the deploy's end; an unknown outcome keeps it.
      engine.generatedNameGuard?.noteFailed(logicalId, error);
      throw error;
    }
  }

  engine.generatedNameGuard?.noteReturned(logicalId);

  // Issue #2274: BEFORE the record is built, so the needles exist by the
  // time anything is persisted, and before any dependent resolves against
  // this resource's fresh attributes.
  registerNoEchoAttributes(
    engine.secretsRun,
    engine.maskingDeps(),
    logicalId,
    result,
    createSecrets,
    resolvedProps,
    stackName
  );

  // Extract ALL dependencies from template (Ref, Fn::GetAtt, DependsOn)
  // so that deletion order is correct even without implicit type-based deps
  const dependencies = extractAllDependencies(template, logicalId);
  const templateAttrs = extractTemplateAttributes(template, logicalId);

  const recordedProperties = propertiesToRecord(
    resolvedProps,
    result,
    resourceType,
    createDecision.provisionedBy
  );
  stateResources[logicalId] = {
    physicalId: result.physicalId,
    // go-to-k/cdkd#5064 phase 2: the generation this create's name was
    // derived at -- past a retired one for a re-added logical id, else 0
    // (written as nothing). Never on a legacy stack.
    ...(getCurrentStackInstanceId() !== undefined &&
      nameGenerationField(currentNameGeneration(logicalId) ?? 0)),
    resourceType,
    properties: recordedProperties,
    // #2790: the evidence that a kept create-only key never reached AWS.
    ...acceptedCreateOnlyDropsField(
      recordedProperties,
      resourceType,
      createDecision.provisionedBy,
      'new-resource'
    ),
    // The REAL attribute values, deliberately: this in-memory record is
    // what `Fn::GetAtt` serves to dependents in this same run, and
    // CloudFormation delivers a `NoEcho` custom resource's `Data` to a
    // dependent in the clear (issue #2274, measured). Masking happens at
    // the PERSIST choke point, from the needles registered above.
    ...(result.attributes && { attributes: result.attributes }),
    // go-to-k/cdkd#3869: a nested-stack row's outputs holding a child's
    // secret-derived name, BEFORE any dependent reads one.
    ...secretNamedAttributesField(result),
    ...(dependencies && dependencies.length > 0 && { dependencies }),
    ...templateAttrs,
    provisionedBy: createDecision.provisionedBy,
    ...baselinePendingField(engine.options, createProvider), // #8575: until the drain installs it
    ...(typedPayloadLeaves !== undefined && { typedPayloadLeaves }),
    ...customResourceStackIdField(customResourceStackId),
  };
  engine.stackRecordsView?.ccCreateKeys?.record(logicalId, stateResources[logicalId]);
  // State now holds the resource, so no later failure journals an orphan (#5511).
  clearCreatedReport();
  engine.recordInlinePolicyWrite(logicalId, 'create');
  // go-to-k/cdkd#4656: does the provider echo a create-only value a `NoEcho`
  // parameter fed exactly? Read once, against the masked record.
  await establishNoEchoEchoFidelity(
    engine.noEchoRun,
    engine.noEchoDeps(),
    logicalId,
    stateResources[logicalId]!,
    resolvedProps,
    stateResources,
    createSecrets
  );

  const createCaptureSiblings = await buildObservedCaptureSiblings(
    {
      options: engine.options,
      buildResolverContext: (...args) =>
        buildResolverContext(engine.resolverContextDeps(), ...args),
      resolver: engine.resolver,
    },
    resourceType,
    logicalId,
    result.physicalId,
    template,
    stateResources,
    stackName,
    parameterValues,
    conditions
  );
  engine.observedCapture.kickOffObservedCapture(
    createProvider,
    logicalId,
    result.physicalId,
    resourceType,
    resolvedProps,
    { ...createCaptureSiblings, afterOwnWrite: true },
    createSecrets,
    undefined,
    // go-to-k/cdkd#8171: the keys the provider reports it wrote.
    ownWriteSentOf(result)
  );

  if (counts) counts.created++;
  if (progress) progress.current++;
  const createPrefix = progress ? `[${progress.current}/${progress.total}] ` : '  ';
  renderer.removeTask(logicalId);
  engine.logger.info(
    safeMsg`${createPrefix}${formatResourceLine('created', logicalId, resourceType)}`
  );
  return;
}

/**
 * go-to-k/cdkd#5064 phase 2: a replacement's create of its new resource, which
 * on a stack with an instance id asks for the NEXT generation's generated name
 * (bound by the caller): checked by the generated-name guard as a plain create
 * is ({@link refuseUnlicensedGeneratedName}), and its outcome noted so the
 * deploy's end keeps the intent of a create whose outcome is unknown. A create
 * the guard was not asked about runs as before.
 */
export async function guardedReplacementCreate<T>(
  engine: DeployEngine,
  input: {
    logicalId: string;
    resourceType: string;
    stackName: string;
    createdVia: ProvisionedBy | undefined;
    resolvedProps: Record<string, unknown>;
    /**
     * The create keeps the old record's generation (a resource that went with
     * its re-created parent): the guard planned the NEXT one's name, which this
     * create does not send, so it is not asked.
     */
    keepsName?: boolean;
  },
  createCall: () => Promise<T>
): Promise<T> {
  // go-to-k/cdkd#8770: an abandoned Cloud Control CREATE's token is noted.
  const create = (): Promise<T> =>
    engine.replacementRun.noteAbandonedCreate(input.logicalId, createCall);
  const guard = engine.generatedNameGuard;
  if (input.keepsName === true || guard?.candidate(input.logicalId) === undefined) {
    return create();
  }
  const licensedHolder = await refuseUnlicensedGeneratedName(engine, input);
  guard.noteSent(input.logicalId);
  let result: T;
  try {
    result = await withLicensedNameHolder(licensedHolder, create);
  } catch (error) {
    guard.noteFailed(input.logicalId, error);
    throw error;
  }
  guard.noteReturned(input.logicalId);
  return result;
}

/**
 * go-to-k/cdkd#4705: act on the verdict for this create's cdkd-generated name
 * (`GeneratedNameGuard.admit`, which also records the name as this stack's
 * intent right before the create). A free name, or a holder this stack's own
 * evidence names, creates as before; a lookup the service refused (403) warns
 * and creates; any other holder, or a lookup that failed otherwise, refuses
 * this create before it is sent -- CloudFormation fails a create whose name is
 * taken with "already exists", and cdkd's create of these types would instead
 * take the resource over and record it as this stack's.
 *
 * Returns the licensed holder's physical id, which the create is run with
 * (`withLicensedNameHolder`, go-to-k/cdkd#6655), else `undefined`.
 */
async function refuseUnlicensedGeneratedName(
  engine: DeployEngine,
  input: {
    logicalId: string;
    resourceType: string;
    stackName: string;
    createdVia: ProvisionedBy | undefined;
    resolvedProps: Record<string, unknown>;
  }
): Promise<string | undefined> {
  const { logicalId, resourceType } = input;
  const asked = engine.generatedNameGuard?.candidate(logicalId);
  // Routed to Cloud Control at create time after all: its handlers refuse an
  // existing name themselves.
  if (asked === undefined || input.createdVia === 'cc-api') return;
  const verdict = await engine.generatedNameGuard!.admit(logicalId, input.resolvedProps);
  if (verdict === undefined) return;
  const subject = `${displaySafe(logicalId)} (${displaySafe(resourceType)})`;
  // A deferred lookup asked for the name derived from the resolved
  // properties (go-to-k/cdkd#6100), so read it again after `admit`.
  const checked = engine.generatedNameGuard!.candidate(logicalId) ?? asked;
  const named = `the cdkd-generated ${checked.property ?? 'name'} ${displaySafe(checked.name)}`;
  // go-to-k/cdkd#6655: a log group's create refuses a taken name itself (except
  // a holder the generated-name guard licensed); it is checked for that license
  // and for the `cdkd import` advice, so its refusals say so instead.
  const refusesItself = resourceType === 'AWS::Logs::LogGroup';
  const adoptsText = refusesItself
    ? `cdkd checks a log group's name before its create, as CloudFormation refuses a taken one`
    : `its create API hands back or overwrites an existing resource of that name instead of ` +
      `refusing it`;
  const refuse = (message: string): never => {
    throw markNonRetryable(
      markRefusedBeforeApplying(new CdkdError(message, 'GENERATED_NAME_HELD'))
    );
  };
  switch (verdict.kind) {
    case 'free':
      return;
    case 'licensed':
      // go-to-k/cdkd#6655: a create that refuses an existing name (a log
      // group) takes back this holder and no other.
      return verdict.holder;
    case 'unchecked':
      engine.logger.warn(
        safeMsg`${subject} is created with ${named} without checking whether another resource already ` +
          safeMsg`holds it: the lookup was refused (${describeAwsFailure(verdict.error).summary}). ` +
          `Grant this identity the type's Describe / List permission to have cdkd refuse ` +
          `taking over another deployment's resource.`
      );
      return;
    case 'failed':
      // go-to-k/cdkd#4705 review H-4: a Ctrl-C ended the deletion cooldown --
      // an interrupt, never a refusal (and never a rollback trigger).
      if (isInterruptedWaitError(verdict.error)) throw verdict.error;
      // go-to-k/cdkd#6100: deterministic, so a re-run would not help.
      if (verdict.error instanceof GeneratedNameMismatchError) {
        return refuse(
          `${subject} is created with a cdkd-generated ${checked.property ?? 'name'}, and ` +
            `${adoptsText}, but cdkd internal error: ${displaySafe(verdict.error.message)}. ` +
            `${displaySafe(logicalId)} was not created, since the name it would take was never ` +
            `checked. Please report this at https://github.com/go-to-k/cdkd/issues.`
        );
      }
      return refuse(
        `${subject} is created with ${named}, and ${adoptsText}, but cdkd could not check ` +
          `whether another resource already holds it (${describeAwsFailure(verdict.error).summary}). ` +
          `${displaySafe(logicalId)} was not created. Re-run the deploy once the check can succeed.`
      );
    case 'held': {
      const nested = input.stackName.includes('~');
      const top = input.stackName.split('~')[0]!;
      const importLine = nested
        ? `adopt it through the top-level stack ${quotedOrDescribed(top, 'stack name')} with ${proseQuoted(cdkdRemedy('cdkd import'), '`')}`
        : `adopt it with ${proseQuoted(
            pasteableCommand(
              'cdkd import',
              [
                { value: input.stackName, hole: 'stack' },
                {
                  flag: '--resource',
                  value: `${logicalId}=${verdict.holder}`,
                  hole: 'logicalId=physicalId',
                },
              ],
              recoveryCommandFlags(engine.options.refusalRecovery).flags
            ).command,
            '`'
          )}`;
      if (verdict.ownIntent !== undefined) {
        // Review D1 (the maintainer's decision): this stack's ledger names the
        // name, but cannot prove this holder is what its create made.
        const why =
          verdict.ownIntent === 'abandoned'
            ? 'a deploy of this stack that was killed or force-unlocked'
            : 'a create of this stack that came back failed (a timeout or a server error)';
        return refuse(
          `${subject} would be created with ${named}, which an existing resource ` +
            `(${displaySafe(verdict.holder)}) already holds. This stack's create-token ledger ` +
            `records that ${why} sent this name, but this type reports no creation time, so cdkd ` +
            `cannot tell that resource is the one it made rather than another deployment's ` +
            `created since. ` +
            (refusesItself
              ? ''
              : `Since ${adoptsText}, creating it would take that resource over. `) +
            `${displaySafe(logicalId)} was not created. The likely cause: the resource is this ` +
            `stack's own, from that deploy. If it is, ${importLine} and re-run; if it is not, ` +
            `this stack is also deployed under another state backend.`
        );
      }
      return refuse(
        `${subject} would be created with ${named}, which an existing resource ` +
          `(${displaySafe(verdict.holder)}) already holds, and nothing this stack records names ` +
          `that resource: not its state, its rollback journal or create-token ledger, nor what a ` +
          `destroy of it under this state prefix kept. ` +
          (refusesItself
            ? `CloudFormation refuses it with "already exists". `
            : `Since ${adoptsText}, creating it would take that resource over, as CloudFormation ` +
              `refuses with "already exists". `) +
          `${displaySafe(logicalId)} was not created. The likely cause: this stack is also deployed under another state backend ` +
          `(another --state-prefix, --state-bucket or account), where cdkd generates the same ` +
          `names. One stack name per account and region is supported: ` +
          `deploy it under one backend only, or give this stack another name. If the resource ` +
          `is this stack's own, ${importLine} and re-run.`
      );
    }
  }
}

/**
 * Refuse a plain CREATE whose explicit name another resource already holds,
 * for a type whose SDK create would hand that resource back or overwrite it
 * instead of failing (go-to-k/cdkd#4180, {@link createNameQuestion}). Without
 * it the deploy "succeeds" with the existing resource, records it as this
 * stack's, and a later `cdkd destroy` deletes it. CloudFormation fails the
 * same create with "already exists", so this refuses with nothing created —
 * also when the lookup cannot be made or fails, since a guess either way can
 * take over someone else's resource.
 *
 * A holder this stack's state records under ANOTHER logical id (a construct
 * moved or renamed, keeping its explicit name) is refused with its own
 * advice: deleting or importing it would hand one resource to two records,
 * and the plan's later DELETE of the old id would then delete it.
 *
 * The lookup and the create are two calls: a resource created under the name
 * between them is not seen.
 */
async function refuseTakenCreateName(
  engine: DeployEngine,
  input: {
    logicalId: string;
    resourceType: string;
    stackName: string;
    createProvider: ResourceProvider;
    createdVia: ProvisionedBy | undefined;
    createProps: Record<string, unknown>;
    secrets: RecordedSecretValues;
    stateResources: Record<string, ResourceState>;
  }
): Promise<void> {
  const { logicalId, resourceType, secrets } = input;
  const question = createNameQuestion({
    resourceType,
    createdVia: input.createdVia,
    properties: input.createProps,
  });
  if (question === undefined) return;
  // Every SDK provider of a name-adopting type implements `import()` (pinned
  // in `replacement-name-holder.test.ts`); one without it is a test double.
  const lookup = input.createProvider.import?.bind(input.createProvider);
  if (lookup === undefined) return;

  // Mask BEFORE sanitizing: `displaySafe` rewrites control characters, after
  // which a secret-derived value no longer matches its needle.
  // A secret-derived name a provider rewrites before sending (ELBv2) is
  // printed by AWS, and in the holder's ARN, in a spelling the recorded
  // secrets do not match: mask that spelling too.
  const maskName = maskRewrittenSentName(resourceType, input.createProps, logicalId, (text) =>
    maskSecretsInText(text, secrets)
  );
  const shown = (value: string): string => displaySafe(maskName(value));
  const subject = `${displaySafe(logicalId)} (${displaySafe(resourceType)})`;
  const named = `${question.property} ${shown(question.desiredName)}`;
  // go-to-k/cdkd#6655: a log group's create refuses a taken name itself (except
  // a holder the generated-name guard licensed); it is checked for that license
  // and for the `cdkd import` advice, so its refusals say so instead.
  const refusesItself = resourceType === 'AWS::Logs::LogGroup';
  const adoptsText = refusesItself
    ? `cdkd checks a log group's name before its create, as CloudFormation refuses a taken one`
    : `its create API hands back or overwrites an existing resource of that name instead of ` +
      `refusing it`;
  // Marked refused-before-applying (go-to-k/cdkd#4356): every arm refuses
  // BEFORE the create call, so nothing was created, and the deploy then
  // journals no failed op the rollback could misdescribe.
  // `redactedCause`: the message withholds AWS text `cause` carries, so the
  // classifiers read the chain (`markRedactedCause`, go-to-k/cdkd#2319).
  const refuse = (message: string, cause?: unknown, redactedCause = false): never => {
    const refusal = new CdkdError(
      maskName(message),
      'NAMED_CREATE_COLLISION',
      cause instanceof Error ? cause : undefined
    );
    throw markNonRetryable(
      markRefusedBeforeApplying(
        redactedCause && cause instanceof Error ? markRedactedCause(refusal) : refusal
      )
    );
  };

  // Step Functions and SNS are looked up by the ARN the name would take.
  let knownPhysicalId: string | undefined;
  const byArn = ['AWS::SNS::Topic', 'AWS::StepFunctions::StateMachine'].includes(resourceType)
    ? createLookupArn(resourceType, question.desiredName, await getAccountInfo(engine.stackRegion))
    : undefined;
  if (byArn !== undefined && 'unbuildable' in byArn) {
    return refuse(
      byArn.unbuildable === 'name'
        ? `${subject} is created with ${named}, and ${adoptsText}, but cdkd cannot build the ` +
            `ARN that name would take to check whether another resource already holds it: ` +
            `the name contains ":". Nothing was created. Choose a name without ":".`
        : `${subject} is created with ${named}, and ${adoptsText}, but cdkd cannot check ` +
            `whether another resource already holds it: STS did not report this deploy's ` +
            `account. Nothing was created. Re-run the deploy once STS can report the account.`
    );
  }
  if (byArn !== undefined) knownPhysicalId = byArn.arn;

  let found: Awaited<ReturnType<NonNullable<ResourceProvider['import']>>>;
  try {
    found = await engine.withRetry(
      () =>
        lookup({
          logicalId,
          resourceType,
          stackName: input.stackName,
          region: engine.stackRegion,
          // The name as a STRING: a provider's lookup reads only a string
          // name, so a numeric one (which the create sends as its decimal
          // spelling) would otherwise look up nothing and read as free.
          properties: { ...input.createProps, [question.property]: question.desiredName },
          ...(knownPhysicalId !== undefined && { knownPhysicalId }),
        }),
      logicalId,
      undefined,
      undefined,
      input.createProvider
    );
  } catch (probeError) {
    if (probeErrorMeansNameHeld(resourceType, probeError)) {
      return refuse(
        `${subject} is created with ${named}, and S3 answered 403 Forbidden for that bucket: ` +
          `another account owns that name, or a bucket of this account denies this identity ` +
          `\`s3:ListBucket\`, or the request's credentials were rejected. Nothing was created. ` +
          `Choose another name, or if the bucket is yours grant \`s3:ListBucket\` on it (or ` +
          `delete it) and re-run.`,
        probeError
      );
    }
    const status = (probeError as { $metadata?: { httpStatusCode?: unknown } } | null)?.$metadata
      ?.httpStatusCode;
    if (resourceType === 'AWS::S3::Bucket' && status === 301) {
      return refuse(
        `${subject} is created with ${named}, and S3 answered 301 for that bucket: a bucket of ` +
          `that name already exists in another region. Nothing was created. Choose another ` +
          `name, or delete that bucket if it is yours and re-run.`,
        probeError
      );
    }
    // go-to-k/cdkd#2319: as the replacement probe's twin in `replacement.ts`,
    // an AWS-authored failure is named by its class (the thrown message is
    // persisted, and an `AccessDenied` names the caller's ARN), with AWS's
    // text in `debug`; a cdkd-authored or transport failure keeps its text.
    const failure = describeAwsFailure(probeError);
    const failureText = (text: string): string =>
      `${subject} is created with ${named}, and ${adoptsText}, but cdkd could not check ` +
      `whether another resource already holds it: ${text}${text.endsWith('.') ? '' : '.'} ` +
      `Nothing was created. Re-run the deploy once the check can succeed.`;
    const awsText = displayAwsMessage(maskName(failure.detail));
    if (!failure.redacted) return refuse(failureText(awsText), probeError);
    engine.logger.debug(maskName(failureText(awsText)));
    return refuse(failureText(displaySafe(maskName(failure.summary))), probeError, true);
  }
  if (found === null) return;
  const holderId = found.physicalId;
  const ownHolder = Object.entries(input.stateResources).find(
    ([otherId, record]) =>
      otherId !== logicalId &&
      record.resourceType === resourceType &&
      probeFoundSameId(resourceType, record.physicalId, holderId)
  );
  if (ownHolder !== undefined) {
    return refuse(
      `${subject} is created with ${named}, which this stack's ${displaySafe(ownHolder[0])} ` +
        `(${shown(displayPhysicalId(resourceType, holderId))}) already holds — a construct moved or renamed keeps its explicit ` +
        `name under a new logical id. ` +
        (refusesItself
          ? ''
          : `Since ${adoptsText}, the create would hand back that resource and the removal of ` +
            `${displaySafe(ownHolder[0])} would then delete it. `) +
        `Nothing was created. Give the new resource another name, or deploy the removal of ` +
        `${displaySafe(ownHolder[0])} first. Do not delete or import that resource: it is ` +
        `already this stack's.`
    );
  }
  // go-to-k/cdkd#8751: or a record of another container of this stack's
  // state (an old copy an earlier deploy replaced and keeps to delete, a
  // rollback's orphan record): named as the stack's own, never to import.
  const host = engine.replacementRun.supersededHost;
  const ownRecord = ownStateRecordHolding(
    {
      ...(host?.supersededResources !== undefined && {
        supersededResources: host.supersededResources,
      }),
      ...(host?.orphans !== undefined && { orphans: host.orphans }),
    },
    resourceType,
    (id) => probeFoundSameId(resourceType, id, holderId)
  );
  if (ownRecord !== undefined) {
    return refuse(
      `${subject} is created with ${named}, and a resource of this stack's state already ` +
        `holds that name. Nothing was created. ${ownStateRecordRemedy(ownRecord, input.stackName)}`
    );
  }
  // A nested-stack child (`<parent>~<logicalId>`) cannot be a `cdkd import`
  // target: import resolves top-level stacks from the assembly only, the
  // reason `orphanedNameCollisionAdvice` withholds the command there too.
  const ownCase =
    `if the resource is this stack's own (left by an earlier interrupted deploy, or kept by an ` +
    `earlier \`cdkd destroy\` under DeletionPolicy: Retain)`;
  // The adopt command, on a line of its own and last (the `pasteableCommand`
  // contract). Withheld for S3, whose lookup (`HeadBucket`, no expected
  // owner) also finds another account's listable bucket, and when the mask
  // rewrites any part of the command: the masked spelling names nothing.
  const built =
    input.stackName.includes('~') || resourceType === 'AWS::S3::Bucket'
      ? undefined
      : pasteableCommand('cdkd import', [
          { value: input.stackName, hole: 'stack' },
          { flag: '--resource', value: `${logicalId}=${holderId}`, hole: 'logicalId=physicalId' },
        ]);
  const adopt =
    built !== undefined && maskName(built.command) === built.command ? built : undefined;
  const ownRemedy = input.stackName.includes('~')
    ? `${ownCase}, delete it and re-run.`
    : adopt !== undefined
      ? `${ownCase}, delete it, or adopt it with ${proseQuoted(cdkdRemedy('cdkd import'), '`')} using the command below and re-run.`
      : `${ownCase}, delete it or adopt it with ${proseQuoted(cdkdRemedy('cdkd import'), '`')} and re-run.`;
  const holeNote =
    adopt === undefined || adopt.withheld.length === 0
      ? ''
      : ` The command below prints a quoted hole in place of a value cdkd will not name on a ` +
        `command line; replace it whole, quotes included, with your stack name or ` +
        `'<logicalId>=<physicalId>', shell-quoted.`;
  return refuse(
    `${subject} is created with ${named}, and an existing resource ` +
      `(${shown(displayPhysicalId(resourceType, holderId))}) already holds that name. ` +
      (refusesItself
        ? `A log group's create refuses a taken name, as CloudFormation's does. `
        : `Since ${adoptsText}, creating it would take that resource over and record it as ` +
          `this stack's, for a later \`cdkd destroy\` to delete. `) +
      `Nothing was created. Choose a name no other resource holds; ` +
      ownRemedy +
      holeNote +
      (adopt === undefined
        ? ''
        : `\nCONFIRM IT IS YOURS FIRST: another stack or app may own a resource of that name, ` +
          `and adopting it hands that resource to this stack's \`cdkd destroy\`.` +
          `\nAdopt with: ${adopt.command}`)
  );
}
