import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { refuseSecretDerivedName } from './cross-stack/derived-name.js';
import { crossStackTaintOf, markCrossStackReadTainted } from './display-taint.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { cfnStackNameOfStackId, describeAvailableOutputs } from './cfn-fallback.js';
import { displayLeaf, displayMaskedIdent, logOperand } from './masking-display.js';
import { resolveLookupOperand, taintComputedResult } from './computed-taint.js';
import { logTextOfLeaf, regionLogText } from './masking.js';
import { getCrossAccountStackState, getSameAccountStackState } from './stack-state.js';
import { reresolveCrossStackValue } from './cross-stack.js';
import { recordCredentialNeedlesOfState } from './cross-stack/producer-credentials.js';
import { recordHoldsNothing } from '../../state/record-holds-nothing.js';
import { hasReadableOutputs } from '../../state/malformed-resources-bag.js';
import { S3StateBackend } from '../../state/s3-state-backend.js';
import { canonicalizeRegion, sameRegion } from '../../utils/aws-partition.js';
import {
  ROLE_ARN_MAX_CODE_POINTS,
  STACK_REF_MAX_CODE_POINTS,
  asIsMessage,
  displayIdent,
  displaySafe,
  safeMsg,
} from '../../utils/display-safe.js';
import {
  CrossAccountSecretRefusalError,
  MalformedProducerRecordRefusalError,
} from '../../utils/error-handler.js';
import {
  type ResolverContext,
  carriesDynamicReference,
  isClientSafeRegion,
  quotedRender,
} from './support.js';
import { markNonRetryable } from '../retryable-errors.js';
import { IntrinsicResolutionRefusalError } from '../../utils/error-handler.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import {
  type CdkCrossAccountRefVerdict,
  cdkCrossAccountRefRefusal,
  classifyCdkCrossAccountRef,
  describeInnermostAwsError,
  innermostCause,
  isLookupRoleDenial,
  noLookupRoleReason,
  producerAbsentReason,
  roleArnOf,
  roleArnShape,
} from './cdk-cross-account-ref.js';
import { SECRET_MASK, crossStackSourceKey } from '../secret-redaction.js';
import { maskStateReadError } from './stack-output/name-masks.js';

export async function resolveGetStackOutput(
  resolver: IntrinsicFunctionResolver,
  arg: unknown,
  context: ResolverContext
): Promise<unknown> {
  if (!arg || typeof arg !== 'object' || Array.isArray(arg)) {
    throw markNonRetryable(
      new Error(
        `Fn::GetStackOutput: argument must be an object with StackName/OutputName/Region/RoleArn, got ${
          arg === null ? 'null' : Array.isArray(arg) ? 'array' : typeof arg
        }`
      )
    );
  }
  const args = arg as Record<string, unknown>;

  if (!('StackName' in args)) {
    throw markNonRetryable(new Error('Fn::GetStackOutput: StackName is required'));
  }
  if (!('OutputName' in args)) {
    throw markNonRetryable(new Error('Fn::GetStackOutput: OutputName is required'));
  }

  // Built from the RAW args so it equals the persist path's key over the unresolved template leaf.
  const sourceKey = crossStackSourceKey({ 'Fn::GetStackOutput': args });

  const stackName = await resolver.resolveValue(args['StackName'], context);
  if (typeof stackName !== 'string' || stackName === '') {
    throw markNonRetryable(
      new Error(
        `Fn::GetStackOutput: StackName must resolve to a non-empty string, got ${typeof stackName}`
      )
    );
  }
  refuseSecretDerivedName('Fn::GetStackOutput', 'StackName', args['StackName'], context);

  const outputName = await resolver.resolveValue(args['OutputName'], context);
  if (typeof outputName !== 'string' || outputName === '') {
    throw markNonRetryable(
      new Error(
        `Fn::GetStackOutput: OutputName must resolve to a non-empty string, got ${typeof outputName}`
      )
    );
  }
  refuseSecretDerivedName('Fn::GetStackOutput', 'OutputName', args['OutputName'], context);

  let region = resolver.resolverRegion;
  let loggedRegionText = logTextOfLeaf(resolver, region, context);
  let regionMasked = false;
  if ('Region' in args && args['Region'] !== undefined && args['Region'] !== null) {
    const {
      value: resolvedRegion,
      masked,
      twinSafe,
    } = await resolveLookupOperand(resolver, args['Region'], context);
    regionMasked = masked;
    if (typeof resolvedRegion !== 'string' || resolvedRegion === '') {
      throw markNonRetryable(
        new Error(
          `Fn::GetStackOutput: Region must resolve to a non-empty string, got ${typeof resolvedRegion}`
        )
      );
    }
    // Template-derived region reaches the SDK endpoint hostname and S3 state key: validate it, and
    // never fall back to another region.
    const requestedRegion = canonicalizeRegion(resolvedRegion);
    if (!isClientSafeRegion(requestedRegion)) {
      // Mask from the raw value: canonicalizing lowercases it past the log-twin lookup.
      throw markNonRetryable(
        new Error(
          // allow-raw-region-compare: a mask test (did the log text alter this value?), not a region equality.
          `Fn::GetStackOutput: ${logOperand(resolver, logTextOfLeaf(resolver, resolvedRegion, context) !== resolvedRegion ? SECRET_MASK : resolvedRegion, context, { render: (text) => displayMaskedIdent(resolver, text, context, 64) })} is not a ` +
            `valid AWS region name. The region selects both the AWS endpoint and the state-file ` +
            `key, so cdkd will not use it.`
        )
      );
    }
    region = requestedRegion;
    const regionText = regionLogText(resolver, resolvedRegion, context);
    // allow-raw-region-compare: did the log text alter this value, not a region equality.
    const untwinned = regionText === requestedRegion;
    // A re-resolution's origin prints it outside this frame: a tainted region prints as the mask.
    loggedRegionText = masked && (!twinSafe || untwinned) ? SECRET_MASK : regionText;
  }

  let roleArn: string | undefined;
  let cdkRef:
    | Extract<CdkCrossAccountRefVerdict, { kind: 'generated' | 'producer-absent' }>
    | undefined;
  if ('RoleArn' in args && args['RoleArn'] !== undefined && args['RoleArn'] !== null) {
    const raw = args['RoleArn'];
    const refuseNonLiteral = (): Error =>
      // JSON.stringify passes U+2028/U+2029 and bidi overrides through, so echo the shape through
      // the builder.
      markNonRetryable(
        new Error(
          `Fn::GetStackOutput: RoleArn must be a literal string in the template ` +
            `(no Ref / Fn::GetAtt / Fn::Sub allowed for cross-account references). ` +
            `Got ${
              raw === null ? 'null' : Array.isArray(raw) ? 'array' : typeof raw
            }${typeof raw === 'object' ? ` (intrinsic shape: ${logOperand(resolver, JSON.stringify(raw).slice(0, 80), context, { render: 'plain' })})` : ''}.`
        )
      );
    const shape = roleArnShape(raw);
    if ((typeof raw !== 'string' || raw === '') && shape === undefined) throw refuseNonLiteral();
    if (shape !== undefined) {
      const key = JSON.stringify([
        shape.form,
        stackName,
        shape.accountId,
        canonicalizeRegion(region),
        shape.roleName,
      ]);
      let verdict = resolver.cdkCrossAccountRefVerdicts.get(key);
      if (verdict === undefined) {
        verdict = classifyCdkCrossAccountRef(shape, stackName, region, resolver.producerLookup);
        resolver.cdkCrossAccountRefVerdicts.set(key, verdict);
      }
      if (verdict.kind === 'not-generated' && typeof raw !== 'string') throw refuseNonLiteral();
      if (verdict.kind !== 'not-generated') cdkRef = verdict;
    }
    roleArn = typeof raw === 'string' ? raw : shape && roleArnOf(shape, region);
  }

  if (
    !roleArn &&
    context.stackName &&
    context.stackName === stackName &&
    // Fold both regions only for this comparison: the raw values are state-key segments.
    sameRegion(region, resolver.resolverRegion)
  ) {
    throw markNonRetryable(
      new Error(
        `Fn::GetStackOutput: cannot reference own stack ` +
          `${logOperand(resolver, stackName, context, { render: (text) => displayMaskedIdent(resolver, text, context, STACK_REF_MAX_CODE_POINTS) })} in the same region ` +
          `${logOperand(resolver, loggedRegionText, context, { render: (text) => displayMaskedIdent(resolver, text, context) })}`
      )
    );
  }

  const loggedStackName = logOperand(resolver, stackName, context, {
    render: (text) => displayMaskedIdent(resolver, text, context, STACK_REF_MAX_CODE_POINTS),
  });
  const loggedOutputName = logOperand(resolver, outputName, context, {
    render: (text) => displayMaskedIdent(resolver, text, context),
  });
  const loggedRegion = logOperand(resolver, loggedRegionText, context, { render: 'plain' });
  const plainStackName = logOperand(resolver, stackName, context, { render: 'plain' });
  // Rendered before the taint: the region selects which producer record is read.
  taintComputedResult([regionMasked]);
  const shownRoleArn = roleArn
    ? displayIdent(roleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })
    : '';
  resolver.logger.debug(
    `Resolving Fn::GetStackOutput: StackName=${loggedStackName}, Region=${loggedRegion}, ` +
      `OutputName=${loggedOutputName}${roleArn ? `, RoleArn=${shownRoleArn}` : ''}`
  );

  if (crossStackTaintOf(context)?.stackOutputTainted(region, stackName, outputName) === true) {
    markCrossStackReadTainted();
  }
  const previewed = roleArn
    ? undefined
    : context.crossStackPreview?.stackOutput(region, stackName, outputName);
  if (previewed) {
    if (previewed.kind === 'removed') {
      const reason =
        `Fn::GetStackOutput: StackName=${loggedStackName}, OutputName=${loggedOutputName}: the stack, ` +
        `which this run deploys first, removes this output, so \`cdkd deploy\` fails on this read. ` +
        `Remove the read, or keep the output.`;
      resolver.onRemovedRead?.(reason);
      throw markNonRetryable(new IntrinsicResolutionRefusalError(reason));
    }
    if (previewed.kind === 'unknown') {
      throw markNonRetryable(
        new IntrinsicResolutionRefusalError(
          `Fn::GetStackOutput: StackName=${loggedStackName}, OutputName=${loggedOutputName}: ` +
            `the stack, diffed in this run, publishes a new value only when it deploys`
        )
      );
    }
    resolver.logger.info(
      safeMsg`Resolved Fn::GetStackOutput: StackName=${loggedStackName}, OutputName=${loggedOutputName} (from this diff of the stack, which changes it)`
    );
    return previewed.value;
  }

  // The generated role trusts only the consumer's CFn role: read via the producer's lookup role,
  // never the run's own credentials.
  let readRoleArn = roleArn;
  let refuseCdkRead: ((error: unknown) => Error) | undefined;
  if (cdkRef !== undefined) {
    const ref = cdkRef;
    const producerAccount = ref.shape.accountId;
    const refuseCdkRef = (reason: string, cause?: unknown, noLookupRole = false): Error =>
      markNonRetryable(
        new Error(
          cdkCrossAccountRefRefusal({
            consumer: context.stackName
              ? logOperand(resolver, context.stackName, context, {
                  render: (text) =>
                    displayMaskedIdent(resolver, text, context, STACK_REF_MAX_CODE_POINTS),
                })
              : undefined,
            output: loggedOutputName,
            producer: loggedStackName,
            region: displayIdent(loggedRegion),
            producerAccount,
            roleName: displayIdent(ref.shape.roleName),
            consumerAccount: resolver.consumerAccount,
            reason,
            noLookupRole,
          }),
          cause === undefined ? undefined : { cause }
        )
      );
    if (ref.kind === 'producer-absent') {
      throw refuseCdkRef(producerAbsentReason(producerAccount));
    }
    if (ref.lookupRoleArn === undefined) {
      throw refuseCdkRef(noLookupRoleReason(producerAccount), undefined, true);
    }
    readRoleArn = ref.lookupRoleArn;
    const shownLookupRoleArn = displayIdent(readRoleArn, {
      maxCodePoints: ROLE_ARN_MAX_CODE_POINTS,
    });
    // This refusal is persisted in deploy events. An AWS-authored error can name the caller's ARN,
    // so quote only its class and send its text to debug.
    refuseCdkRead = (error: unknown): Error => {
      const denialText = (text: string): string =>
        `assuming the lookup role ${shownLookupRoleArn} or reading cdkd-state-${producerAccount} ` +
        `with it was denied: ${text}`;
      const awsText = describeInnermostAwsError(error);
      const innermost = innermostCause(error);
      const failure = innermost instanceof Error ? describeAwsFailure(innermost) : undefined;
      if (failure?.redacted !== true) return refuseCdkRef(denialText(awsText), error);
      resolver.logger.debug(
        safeMsg`Fn::GetStackOutput: ${asIsMessage(logOperand(resolver, denialText(awsText), context, { render: 'plain' }))}`
      );
      return refuseCdkRef(denialText(displaySafe(failure.summary)), error);
    };
    resolver.logger.debug(
      safeMsg`Fn::GetStackOutput: ${shownRoleArn} is the AWS CDK-generated cross-account reader role; reading through the producer account's lookup role ${shownLookupRoleArn}`
    );
  }
  const shownReadRoleArn =
    readRoleArn === roleArn
      ? shownRoleArn
      : displayIdent(readRoleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS });

  // Reads need the raw names (state keys) and S3StateBackend quotes them unmasked, so mask its
  // errors here.
  let stateData: Awaited<ReturnType<S3StateBackend['getState']>>;
  try {
    stateData = readRoleArn
      ? await getCrossAccountStackState(readRoleArn, stackName, region, context)
      : await getSameAccountStackState(stackName, region, context);
  } catch (error) {
    maskStateReadError(
      resolver,
      refuseCdkRead && isLookupRoleDenial(error) ? refuseCdkRead(error) : error,
      [
        [stackName, plainStackName],
        [region, loggedRegion],
      ],
      context
    );
  }
  // A rolled-back first deploy leaves a record that holds nothing: it answers as if absent.
  const askCfn =
    !roleArn && resolver.cfnFallback && (!stateData || recordHoldsNothing(stateData.state));
  if (askCfn) {
    const cfnOutputs = await resolver.cfnFallbackCache.lookupCfnStackOutputs(
      stackName,
      region,
      context,
      loggedRegionText
    );
    if (cfnOutputs) {
      // Object.hasOwn, not `in`: outputName is template-controlled (e.g. "constructor").
      if (!Object.hasOwn(cfnOutputs, outputName)) {
        const available = describeAvailableOutputs(resolver, Object.keys(cfnOutputs), context);
        throw markNonRetryable(
          new Error(
            `Fn::GetStackOutput: output ${loggedOutputName} not found in CloudFormation stack ` +
              `${loggedStackName} (${displayIdent(loggedRegion)}). Available outputs: ${available}`
          )
        );
      }
      const value = cfnOutputs[outputName];
      // Never log the value: a CFn output has not passed through cdkd's redaction.
      resolver.logger.info(
        `Resolved Fn::GetStackOutput: StackName=${loggedStackName}, Region=${loggedRegion}, ` +
          `OutputName=${loggedOutputName} ` +
          `(from CloudFormation stack outputs; weak reference — producer is not cdkd-managed)`
      );
      // Recorded under the record name the producer takes once migrated to cdkd (#9170); not
      // re-resolved.
      const recordName = context.recordedOutputReads
        ? await resolver.cfnFallbackCache.recordNameOfReadStack(
            stackName,
            region,
            `Fn::GetStackOutput ${loggedStackName}`
          )
        : undefined;
      recordOutputRead(
        resolver,
        context,
        recordName ?? cfnStackNameOfStackId(stackName) ?? stackName,
        region,
        outputName
      );
      return value;
    }
  }
  if (!stateData) {
    // Not markNonRetryable: the CFn fallback swallows any lookup failure, throttles included, so
    // this miss may be transient.
    // cdkd-arn-display: the SECOND substitution of this statement
    // (`!roleArn && resolver.cfnFallback ? … : …`) mentions `roleArn` as a
    // TRUTHINESS TEST and renders neither arm from it -- both arms are
    // constant sentences. The value that IS rendered here is `shownRoleArn`,
    // one substitution up. Annotated rather than restructured because the
    // condition is the right code; the display fence keys on a name appearing
    // in a substitution and cannot tell a test from a render.
    // not-in-class(roleArn ? ` (cross-account via ${shownRoleArn})` : ''): the RoleArn argument, refused unless it is a literal template string.
    // Deliberately NOT `markNonRetryable` (go-to-k/cdkd#1889): with the
    // CloudFormation fallback on, `lookupCfnStackOutputs` answers undefined on
    // ANY lookup failure, a throttle included, so this miss can follow a
    // swallowed transient failure.
    throw new Error(
      `Fn::GetStackOutput: stack ${loggedStackName} not found in region ${displayIdent(loggedRegion)}${
        roleArn ? ` (cross-account via ${shownReadRoleArn})` : ''
      }. ${
        !roleArn && resolver.cfnFallback
          ? `Searched cdkd state and CloudFormation stacks. Make sure the producer stack ` +
            `has been deployed (via cdkd or CloudFormation).`
          : `Make sure the producer stack has been deployed via cdkd.`
      }`
    );
  }

  // State `outputs` is unvalidated (hasOwn on a string resolves one character); an absent bag is
  // an ordinary record.
  if (!hasReadableOutputs(stateData.state)) {
    throw markNonRetryable(
      new MalformedProducerRecordRefusalError(
        `Fn::GetStackOutput: the state record of producer stack ${loggedStackName} ` +
          `(${displayIdent(loggedRegion)}) has no readable 'outputs' map — the record is malformed or ` +
          `truncated. cdkd refuses to resolve from it rather than reading it as a map: ` +
          `'Object.hasOwn' answers TRUE for '0' on a string and for an index on a list, so ` +
          `continuing would resolve ONE CHARACTER or element of the record as this ` +
          `reference's value and this deploy would send it to AWS. Inspect the producer's ` +
          `record with ${proseQuoted(cdkdRemedy('cdkd state show', '--json'))}, repair or remove it, then re-run.`
      )
    );
  }
  const outputs = stateData.state.outputs ?? {};
  if (!Object.hasOwn(outputs, outputName)) {
    const available = describeAvailableOutputs(resolver, Object.keys(outputs), context);
    const missing = new Error(
      `Fn::GetStackOutput: output ${loggedOutputName} not found in stack ${loggedStackName} (${displayIdent(loggedRegion)}). ` +
        `Available outputs: ${available}`
    );
    // The CloudFormation lookup swallows a transient failure, so its miss may be one.
    throw askCfn ? missing : markNonRetryable(missing);
  }

  const value = outputs[outputName];
  // Never log the value: older state can hold the plaintext.
  resolver.logger.info(
    `Resolved Fn::GetStackOutput: StackName=${loggedStackName}, Region=${loggedRegion}, ` +
      `OutputName=${loggedOutputName}${roleArn ? `, RoleArn=${shownRoleArn}` : ''} ` +
      `(${carriesDynamicReference(value) ? 'redacted dynamic reference' : 'literal value'})`
  );
  if (!roleArn) {
    recordOutputRead(resolver, context, stackName, region, outputName);
  }

  // Refuse cross-account secret refs: a lookup would read the consumer account's same-named
  // secret. Diff fetches none, so skip there.
  if (roleArn && !context.skipDynamicReferences && carriesDynamicReference(value)) {
    // `cdkd scrub` matches this subclass by instanceof down the cause chain; keep it and the
    // non-retryable mark.
    throw markNonRetryable(
      new CrossAccountSecretRefusalError(
        `Fn::GetStackOutput: output ${loggedOutputName} of stack ${loggedStackName} (${displayIdent(loggedRegion)}) is a ` +
          `redacted dynamic reference, and this is a CROSS-ACCOUNT reference (RoleArn ` +
          `${shownRoleArn}${
            readRoleArn !== roleArn
              ? `, read through the producer account's CDK lookup role ${shownReadRoleArn}`
              : ''
          }). cdkd will not resolve a producer account's secret with the consumer's ` +
          `credentials — a same-named secret in the consumer account would answer instead. ` +
          `Export a non-secret value (e.g. the secret's ARN) and resolve it in the consumer ` +
          `stack, or reference the producer stack from within its own account.`
      )
    );
  }

  // Cross-account records must never seed the producer-state memo: a same-named local stack would
  // be served them.
  if (roleArn) recordCredentialNeedlesOfState(context, value, stateData.state);
  return await reresolveCrossStackValue(
    resolver,
    value,
    region,
    context,
    `Fn::GetStackOutput ${quotedRender(displayLeaf(resolver, outputName, context), "'")} (producer ${displayLeaf(resolver, stackName, context)} / ${displayLeaf(resolver, loggedRegionText, context)})`,
    sourceKey,
    {
      kind: 'Fn::GetStackOutput',
      stackName,
      region,
      outputKey: outputName,
      ...(roleArn ? { crossAccount: true } : { state: stateData.state }),
    },
    loggedRegionText
  );
}

/**
 * producerRegion is canonical when the template names Region, raw when it defaults to
 * resolverRegion.
 */
export function recordOutputRead(
  _resolver: IntrinsicFunctionResolver,
  context: ResolverContext,
  producerStack: string,
  producerRegion: string,
  outputName: string
): void {
  if (!context.recordedOutputReads) return;
  const dup = context.recordedOutputReads.some(
    (e) =>
      e.sourceStack === producerStack &&
      sameRegion(e.sourceRegion, producerRegion) &&
      e.outputName === outputName
  );
  if (dup) return;
  context.recordedOutputReads.push({
    sourceStack: producerStack,
    sourceRegion: producerRegion,
    outputName,
  });
}

export {
  maskNamedError,
  maskStateReadError,
  namedRequestMasks,
  positionalNameMask,
} from './stack-output/name-masks.js';
