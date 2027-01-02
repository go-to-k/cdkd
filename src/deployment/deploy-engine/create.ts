import { clearCreatedReport } from '../../provisioning/created-resource-sink.js';
import { passHeldTexts } from './held-noecho.js';
import { noEchoDeleteValuesFromResolved } from '../noecho-delete-reresolution.js';
import { createOverOwnLeftover } from './create-over-leftover.js';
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
import { newFsxRoutes } from '../../provisioning/fsx-route-tables.js';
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
import { nestedCreateStarted } from '../unfinished-nested-creates.js';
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
  maskedSpelledFingerprintsFor,
  maskableKeysOf,
  publicReferencesOf,
  recordPassedParameterClasses,
  passedParameterTextsFor,
  recordPassedParameterTexts,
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
  boundCover,
  noEchoMacCover,
  noEchoMacInputBindingsFor,
  passedSecretMacEntriesFor,
} from './noecho-macs.js';
import { baselinePendingField } from '../observed-capture-missed.js';
import {
  ownNameHolderAdvice,
  ownStateRecordHolding,
  ownStateRecordRemedy,
} from '../own-name-holder.js';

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

  const context = buildResolverContext(
    engine.resolverContextDeps(),
    {
      template: template!,
      resources: stateResources,
      ...(parameterValues && { parameters: parameterValues }),
      ...(conditions && { conditions }),
      redactedAttributeReads: [],
      servesHeldOutputs: true,
    },
    stackName
  );

  // Publish the bag before `resolve`: it is filled in place, and a throw mid-resolve must still
  // mask with it.
  if (context.recordedSecretValues) {
    engine.secretsRun.perResourceSecrets.set(logicalId, context.recordedSecretValues);
  }
  const noEchoOverrides = await noEchoAttributeOverridesFor(
    engine.noEchoRun,
    engine.noEchoDeps(),
    desiredProps,
    stateResources,
    stackName
  );
  if (noEchoOverrides !== undefined) context.noEchoAttributeOverrides = noEchoOverrides;
  printNestedStackReadsOnly(context, resourceType, secretNameBagFor(engine.secretsRun, logicalId));
  const resolvedProps = await coerceResolvedProperties(
    engine,
    logicalId,
    resourceType,
    (await engine.resolver.resolve(desiredProps, context)) as Record<string, unknown>,
    context.recordedSecretValues,
    { template, desiredProps, given: context.givenNumberTexts }
  );
  noteSecretNamedRecord(engine.secretsRun, logicalId, { resourceType, properties: resolvedProps });
  refuseRedactedAttributeReads(logicalId, resourceType, context);
  engine.secretsRun.perResourceTemplateProps.set(logicalId, desiredProps);
  engine.secretsRun.createdIds.add(logicalId);
  const fingerprintSources =
    template &&
    maskedInputSources(
      engine.resolverContextDeps(),
      template,
      stateResources,
      conditions,
      stackName
    );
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
    const keys = maskableKeysOf(desiredProps, resolvedProps, context.recordedSecretValues, corpora);
    engine.secretsRun.perResourceInputFingerprints.set(
      logicalId,
      await maskedInputFingerprintsFor(keys, fingerprinter)
    );
    engine.secretsRun.perResourceSpelledFingerprints.set(
      logicalId,
      await maskedSpelledFingerprintsFor(keys, fingerprinter)
    );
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
  await noEchoMacInputBindingsFor(
    engine,
    logicalId,
    boundCover(resourceType, context.recordedSecretValues, macCover),
    fingerprinter,
    engine.secretsRun.perResourceInputFingerprints.get(logicalId)
  );
  await passedSecretMacEntriesFor(
    engine,
    logicalId,
    fingerprinter,
    engine.secretsRun.perResourceInputFingerprints.get(logicalId)
  );
  engine.secretsRun.perResourceResolvedType.set(logicalId, resourceType);
  const createSecrets = context.recordedSecretValues ?? new Map<string, string>();
  if (resourceType === 'AWS::CloudFormation::Stack') {
    recordPassedNoEchoParameters(
      createSecrets,
      desiredProps['Parameters'],
      noEchoPositionSources(engine.noEchoRun, stateResources)
    );
    await passHeldTexts(engine, createSecrets, desiredProps['Parameters'], context);
  }
  if (fingerprintSources !== undefined && resourceType === 'AWS::CloudFormation::Stack') {
    recordPassedParameterClasses(
      createSecrets,
      await classifyPassedParameters(desiredProps['Parameters'], fingerprintSources)
    );
    recordPassedParameterTexts(
      createSecrets,
      await passedParameterTextsFor(desiredProps['Parameters'], fingerprintSources)
    );
  }
  // Must run before the provider call: the secret bag is keyed by plaintext, so equal values
  // collapse.
  recordNestedStackParameterExpressions(createSecrets, resourceType, resolvedProps, desiredProps);

  auditResolvedAssetReferences(engine.options, logicalId, resourceType, resolvedProps);

  engine.attemptedResolvedProps.set(logicalId, resolvedProps);

  const createDecision = engine.providerRegistry.getProviderFor({
    resourceType,
    properties: resolvedProps,
  });
  const createProvider = createDecision.provider;
  const createProps =
    createDecision.provisionedBy === 'cc-api'
      ? preparePropertiesForCcApi(engine.providerRegistry, resourceType, resolvedProps, logicalId)
      : resolvedProps;
  const typedPayloadLeaves = customResourcePayloadLeaves(
    resourceType,
    desiredProps,
    resolvedProps,
    template,
    conditions,
    stateResources
  );
  const customResourceStackId = await customResourceStackIdFor(engine, resourceType, stackName);
  engine.replacementRun.noteCustomRequest(
    logicalId,
    { typedPayloadLeaves, customResourceStackId },
    resolvedProps['ServiceToken'],
    (attempted) =>
      noEchoDeleteValuesFromResolved({
        record: attempted,
        templateResource: template?.Resources?.[logicalId],
        resolvedProperties: resolvedProps,
        noEchoParameters:
          noEchoPositionSources(engine.noEchoRun, stateResources, template, conditions)
            ?.parameters ?? new Set(),
        conditions,
        secrets: createSecrets,
        inputSources: fingerprintSources,
      })
  );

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
    const licensedHolder = await refuseUnlicensedGeneratedName(engine, {
      logicalId,
      resourceType,
      stackName,
      createdVia: createDecision.provisionedBy,
      resolvedProps,
    });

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

    await awaitPendingLambdaFunctionsReferencedBy(logicalId, resourceType, resolvedProps);
    engine.generatedNameGuard?.noteSent(logicalId);
    try {
      result = await createOverOwnLeftover(
        engine,
        {
          logicalId,
          resourceType,
          stackName,
        },
        () =>
          engine.withRetry(
            () =>
              withCurrentResourceSecrets(createSecrets, () =>
                withLicensedNameHolder(licensedHolder, () =>
                  createProvider.create(logicalId, resourceType, createProps, {
                    maskSecrets: createSecretMasker(createSecrets),
                    ...(typedPayloadLeaves !== undefined && { typedPayloadLeaves }),
                    ...(customResourceStackId !== undefined && { customResourceStackId }),
                    ...nestedCreateStarted(
                      engine.saveRecordNow,
                      stateResources,
                      template,
                      resourceType,
                      logicalId
                    ),
                  })
                )
              ),
            logicalId,
            undefined,
            undefined,
            createProvider,
            undefined,
            resourceType
          )
      );
    } catch (error) {
      engine.generatedNameGuard?.noteFailed(logicalId, error);
      throw error;
    }
  }

  engine.generatedNameGuard?.noteReturned(logicalId);

  registerNoEchoAttributes(
    engine.secretsRun,
    engine.maskingDeps(),
    logicalId,
    result,
    createSecrets,
    resolvedProps,
    stackName
  );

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
    ...(getCurrentStackInstanceId() !== undefined &&
      nameGenerationField(currentNameGeneration(logicalId) ?? 0)),
    resourceType,
    properties: recordedProperties,
    ...(resourceType === 'AWS::FSx::FileSystem' &&
      createDecision.provisionedBy === 'sdk' &&
      newFsxRoutes(recordedProperties)),
    ...acceptedCreateOnlyDropsField(
      recordedProperties,
      resourceType,
      createDecision.provisionedBy,
      'new-resource'
    ),
    // Keep real values in memory for dependents (CFn serves `NoEcho` Data in clear); masking
    // happens at persist.
    ...(result.attributes && { attributes: result.attributes }),
    ...secretNamedAttributesField(result),
    ...(dependencies && dependencies.length > 0 && { dependencies }),
    ...templateAttrs,
    provisionedBy: createDecision.provisionedBy,
    ...baselinePendingField(engine.options, createProvider),
    ...(typedPayloadLeaves !== undefined && { typedPayloadLeaves }),
    ...customResourceStackIdField(customResourceStackId),
  };
  engine.stackRecordsView?.ccCreateKeys?.record(logicalId, stateResources[logicalId]);
  clearCreatedReport();
  engine.recordInlinePolicyWrite(logicalId, 'create');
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

export async function guardedReplacementCreate<T>(
  engine: DeployEngine,
  input: {
    logicalId: string;
    resourceType: string;
    stackName: string;
    createdVia: ProvisionedBy | undefined;
    resolvedProps: Record<string, unknown>;
    keepsName?: boolean;
  },
  createCall: () => Promise<T>
): Promise<T> {
  const create = (): Promise<T> =>
    createOverOwnLeftover(engine, input, () =>
      engine.replacementRun.noteAbandonedCreate(input.logicalId, createCall)
    );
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
  if (asked === undefined || input.createdVia === 'cc-api') return;
  const verdict = await engine.generatedNameGuard!.admit(logicalId, input.resolvedProps);
  if (verdict === undefined) return;
  const subject = `${displaySafe(logicalId)} (${displaySafe(resourceType)})`;
  const checked = engine.generatedNameGuard!.candidate(logicalId) ?? asked;
  const named = `the cdkd-generated ${checked.property ?? 'name'} ${displaySafe(checked.name)}`;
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
      if (isInterruptedWaitError(verdict.error)) throw verdict.error;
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
  const lookup = input.createProvider.import?.bind(input.createProvider);
  if (lookup === undefined) return;

  // Mask before `displaySafe`: rewriting control characters stops secret needles matching.
  const maskName = maskRewrittenSentName(resourceType, input.createProps, logicalId, (text) =>
    maskSecretsInText(text, secrets)
  );
  const shown = (value: string): string => displaySafe(maskName(value));
  const subject = `${displaySafe(logicalId)} (${displaySafe(resourceType)})`;
  const named = `${question.property} ${shown(question.desiredName)}`;
  const refusesItself = resourceType === 'AWS::Logs::LogGroup';
  const adoptsText = refusesItself
    ? `cdkd checks a log group's name before its create, as CloudFormation refuses a taken one`
    : `its create API hands back or overwrites an existing resource of that name instead of ` +
      `refusing it`;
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
          // Pass the name as a string: provider lookups ignore a numeric name and would report it
          // free.
          properties: { ...input.createProps, [question.property]: question.desiredName },
          ...(knownPhysicalId !== undefined && { knownPhysicalId }),
        }),
      logicalId,
      undefined,
      undefined,
      input.createProvider
    );
  } catch (probeError) {
    const ownCopyAdvice = ownNameHolderAdvice(
      engine.replacementRun.supersededHost,
      input.stackName,
      logicalId,
      resourceType,
      input.createProps,
      engine.deployStateResources
    );
    if (probeErrorMeansNameHeld(resourceType, probeError)) {
      return refuse(
        `${subject} is created with ${named}, and S3 answered 403 Forbidden for that bucket: ` +
          `another account owns that name, or a bucket of this account denies this identity ` +
          `\`s3:ListBucket\`, or the request's credentials were rejected. Nothing was created. ` +
          `Choose another name, or if the bucket is yours grant \`s3:ListBucket\` on it` +
          (ownCopyAdvice === undefined
            ? ` (or delete it) and re-run.`
            : ` and re-run. ${ownCopyAdvice}`),
        probeError
      );
    }
    const status = (probeError as { $metadata?: { httpStatusCode?: unknown } } | null)?.$metadata
      ?.httpStatusCode;
    if (resourceType === 'AWS::S3::Bucket' && status === 301) {
      return refuse(
        `${subject} is created with ${named}, and S3 answered 301 for that bucket: a bucket of ` +
          `that name already exists in another region. Nothing was created. ` +
          (ownCopyAdvice ??
            `Choose another name, or delete that bucket if it is yours and re-run.`),
        probeError
      );
    }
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
        `holds that name. Nothing was created. ${ownStateRecordRemedy(ownRecord, input.stackName, engine.deployStateResources)}`
    );
  }
  const ownCase =
    `if the resource is this stack's own (left by an earlier interrupted deploy, or kept by an ` +
    `earlier \`cdkd destroy\` under DeletionPolicy: Retain)`;
  // No S3 adopt command: `HeadBucket` without expected owner also finds another account's bucket.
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
