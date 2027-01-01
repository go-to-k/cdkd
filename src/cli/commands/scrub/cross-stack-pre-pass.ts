import { nullPrototypeRecord } from '../../../utils/own-keys.js';
import { boundParameterText } from '../../../utils/parameter-types.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { getLogger } from '../../../utils/logger.js';
import {
  CrossAccountSecretRefusalError,
  MalformedProducerRecordRefusalError,
} from '../../../utils/error-handler.js';
import {
  type IntrinsicFunctionResolver,
  carriesDynamicReference,
  type ResolverContext,
} from '../../../deployment/intrinsic-function-resolver.js';
import { errorCauseChain, maskSecretsInText } from '../../../deployment/secret-redaction.js';
import { displayIdent, displayStackName, safeMsg } from '../../../utils/display-safe.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import {
  isReadableBag,
  producerCoordinateKey,
  producerRecordKey,
} from '../../../state/malformed-resources-bag.js';
import {
  CROSS_STACK_INTRINSIC_KEYS,
  effectiveIntrinsicKey,
  unresolvableCrossStackReadError,
  plaintextProducerCrossStackReadError,
} from './cross-stack-refusals.js';
import {
  type SecretExpressionVerdict,
  storedValueCarriesNoPlaintext,
  producerPublishesSecretExpression,
  buildExportOwnerIndex,
  type ProducerTemplates,
} from './producer-expression.js';
import type { CrossStackPrePassFindings } from './cross-stack-findings.js';
import { maskedIdent, type CrossStackReadOrigin } from './abandoned-scan.js';

/**
 * A failed cross-stack read must be loud here: the main resolution's best-effort catch swallows it
 * and scrub reports clean.
 */
export function makeCrossStackPrePass(deps: {
  stackName: string;
  resolver: IntrinsicFunctionResolver;
  producerTemplates: ProducerTemplates;
  findings: CrossStackPrePassFindings;
  logger: ReturnType<typeof getLogger>;
}): (
  bag: unknown,
  context: ResolverContext,
  origin: CrossStackReadOrigin,
  opts?: { canRefuse?: boolean }
) => Promise<void> {
  const { stackName, resolver, producerTemplates, findings, logger } = deps;
  const shownStackName = displayStackName(stackName);
  const exportOwners = buildExportOwnerIndex(producerTemplates);
  const verdicts = new Map<string, SecretExpressionVerdict>();
  const warnedDamagedProducers = new Set<string>();
  const secretExpressionVerdict = (
    stack: string,
    key: string,
    region: string
  ): SecretExpressionVerdict => {
    const id = JSON.stringify([region, producerCoordinateKey(stack, key)]);
    let verdict = verdicts.get(id);
    if (!verdict) {
      verdict = producerPublishesSecretExpression(
        producerTemplates,
        exportOwners,
        stack,
        key,
        region
      );
      verdicts.set(id, verdict);
    }
    return verdict;
  };

  /**
   * Match this subclass, not IntrinsicResolutionRefusalError (its other throws are user-fixable);
   * resolve() wraps, so walk causes.
   */
  const isByDesignRefusal = (err: unknown): boolean =>
    err instanceof Error &&
    errorCauseChain(err).some((link) => link instanceof CrossAccountSecretRefusalError);

  /**
   * A damaged producer record is an unverifiable finding, not a stack refusal; resolve() wraps, so
   * walk causes.
   */
  const isMalformedProducerRefusal = (err: unknown): boolean =>
    err instanceof Error &&
    errorCauseChain(err).some((link) => link instanceof MalformedProducerRecordRefusalError);

  return async function resolveCrossStackReads(bag, context, origin, opts): Promise<void> {
    const canRefuse = opts?.canRefuse ?? true;
    const secrets = context.recordedSecretValues ?? new Map<string, string>();

    /**
     * Read the bag of the intrinsic under test; `.at(-1)` because the outer read is recorded after
     * its arguments resolve.
     */
    const recordedProducer = (
      key: string,
      probe: ResolverContext
    ): { stack: string; region: string; key: string } | undefined => {
      if (key === 'Fn::GetStackOutput') {
        const read = probe.recordedOutputReads?.at(-1);
        return read
          ? { stack: read.sourceStack, region: read.sourceRegion, key: read.outputName }
          : undefined;
      }
      const imported = probe.recordedImports?.at(-1);
      return imported
        ? { stack: imported.sourceStack, region: imported.sourceRegion, key: imported.exportName }
        : undefined;
    };

    const storedProducerValue = async (
      producer: { stack: string; region: string; key: string },
      backend: ResolverContext['stateBackend'],
      // A position that cannot refuse records no finding: the deploy may never have made this
      // read.
      nodeCanRefuse: boolean
    ): Promise<{ stored: unknown } | undefined> => {
      if (!backend) return undefined;
      const shownProducer = displayStackName(maskSecretsInText(producer.stack, secrets));
      let loaded: Awaited<ReturnType<NonNullable<ResolverContext['stateBackend']>['getState']>>;
      try {
        loaded = await backend.getState(producer.stack, producer.region);
      } catch (err) {
        logger.debug(
          `Scrub of ${shownStackName}: could not re-read producer ` +
            `${shownProducer} ` +
            `(${displayIdent(producer.region)}) to classify its stored value: ` +
            `${maskSecretsInText(describeAwsFailure(err).detail, secrets)}`
        );
        return undefined;
      }
      const outputs = loaded?.state?.outputs;
      // A foreign record's `outputs` may be a string or array (`in` on a string throws); damaged
      // is warned, absent is not.
      if (outputs !== undefined && !isReadableBag(outputs)) {
        // Check before the dedupe Set, so a suppressed position does not use up the record's one
        // warning.
        if (!nodeCanRefuse) {
          logger.debug(
            `Scrub of ${shownStackName}: producer ` +
              `${shownProducer} (${displayIdent(producer.region)}) has no ` +
              `readable 'outputs' map, and this position cannot refuse.`
          );
          return undefined;
        }
        const seenKey = producerRecordKey(producer.stack, producer.region);
        if (!warnedDamagedProducers.has(seenKey)) {
          warnedDamagedProducers.add(seenKey);
          // Must record a finding: a warning alone lets scrub exit 0 over surviving plaintext.
          const detail =
            `the stored value of producer ${shownProducer} ` +
            `(${displayIdent(producer.region)}), whose 'outputs' map cannot be read`;
          findings.unverifiable.push(detail);
          // Both lists: `unverifiable` gates the clean verdict and `--fail`;
          // `damagedProducerRecords` forces exit 2.
          findings.damagedProducerRecords.push(detail);
          logger.warn(
            `Scrub of ${shownStackName}: producer ` +
              `${shownProducer} (${displayIdent(producer.region)}) has no ` +
              `readable 'outputs' map, so its stored value could NOT be classified — this run ` +
              `cannot tell whether it still holds plaintext for the value ${shownStackName} imports ` +
              `from it. ${shownStackName} is scrubbed for everything else. Repair that record and ` +
              `scrub it first.`
          );
        }
        return undefined;
      }
      if (outputs === undefined) return undefined;
      if (!Object.hasOwn(outputs, producer.key)) return undefined;
      return { stored: outputs[producer.key] };
    };

    const readOne = async (
      key: string,
      node: Record<string, unknown>,
      path: string,
      nodeCanRefuse: boolean
    ): Promise<void> => {
      const probe: ResolverContext = {
        ...context,
        recordedImports: [],
        recordedOutputReads: [],
      };
      const where = `${key} in ${origin.text}${path ? ` at ${maskedIdent(path, secrets)}` : ''}`;
      try {
        await resolver.resolve({ [key]: node[key] }, probe);
      } catch (err) {
        // Must precede the by-design branch: a non-refusable position records no finding.
        if (!nodeCanRefuse) {
          logger.debug(
            `Scrub of ${shownStackName}: ${where} could not be resolved, and this position ` +
              `cannot refuse: ${maskSecretsInText(describeAwsFailure(err).detail, secrets)}`
          );
          return;
        }
        if (isByDesignRefusal(err)) {
          const detail = `${where}: ${maskSecretsInText(describeAwsFailure(err).detail, secrets)}`;
          findings.unverifiable.push(detail);
          logger.warn(
            `Scrub of ${shownStackName} cannot verify ${detail} — cdkd declines this read by design, ` +
              `so no re-run can change it. The rest of the stack is still scrubbed; this stack ` +
              `is NOT reported clean.`
          );
          return;
        }
        if (isMalformedProducerRefusal(err)) {
          const detail = `${where}: ${maskSecretsInText(describeAwsFailure(err).detail, secrets)}`;
          findings.unverifiable.push(detail);
          findings.damagedProducerRecords.push(detail);
          logger.warn(
            `Scrub of ${shownStackName} cannot verify ${detail} — the PRODUCER's state record is ` +
              `malformed or truncated, so this run cannot tell whether that producer still ` +
              `holds the plaintext. The rest of the stack is still scrubbed; this stack is NOT ` +
              `reported clean. Repair the producer's record and scrub it first, then re-run.`
          );
          return;
        }
        throw unresolvableCrossStackReadError(origin.text, stackName, key, path, err, secrets);
      }
      for (const entry of probe.recordedImports ?? []) {
        findings.performedReads.imports.push({ entry, canRefuse: nodeCanRefuse });
      }
      for (const entry of probe.recordedOutputReads ?? []) {
        findings.performedReads.outputReads.push({ entry, canRefuse: nodeCanRefuse });
      }
      const producer = recordedProducer(key, probe);
      if (!producer) {
        logger.debug(
          `Scrub of ${shownStackName}: ${where} resolved, but the resolver recorded no cdkd ` +
            `cross-stack read for it — the value came from a CloudFormation fallback or a ` +
            `cross-account arm that records nothing, so scrub cannot name a producer to ` +
            `classify. Not classified as a plaintext producer.`
        );
        return;
      }
      // Producer key and stack name can be resolved secrets, even short ones: mask before bounding
      // or logging.
      const loggedKey = displayIdent(maskSecretsInText(producer.key, secrets));
      const loggedStack = displayStackName(maskSecretsInText(producer.stack, secrets));
      if (!producerTemplates.has(producer.stack)) {
        logger.debug(
          `Scrub of ${shownStackName}: ${where} resolved through producer ${loggedStack} ` +
            `(${displayIdent(producer.region)}), which is not a stack of this app — scrub has no template to ` +
            `classify export ${loggedKey} with. Not classified as a plaintext producer.`
        );
        return;
      }
      const verdict = secretExpressionVerdict(producer.stack, producer.key, producer.region);
      if (verdict.kind === 'no') {
        logger.debug(
          `Scrub of ${shownStackName}: ${where} resolved through producer ${loggedStack}, whose ` +
            `template declares no {{resolve:...}} expression for ${loggedKey} and no ` +
            `re-export chain reaching one. Not classified as a plaintext producer.`
        );
        return;
      }
      // Test the producer's STORED value: the resolved one is plaintext whether or not the
      // producer was scrubbed.
      const stored = await storedProducerValue(producer, context.stateBackend, nodeCanRefuse);
      if (!stored) {
        logger.debug(
          `Scrub of ${shownStackName}: ${where} resolved through producer ${loggedStack} ` +
            `(${displayIdent(producer.region)}), whose state record could not be read or does not carry the ` +
            `key ${loggedKey} — cannot classify, so this is not classified as a plaintext ` +
            `producer.`
        );
        return;
      }
      if (carriesDynamicReference(stored.stored)) {
        logger.debug(
          `Scrub of ${shownStackName}: ${where} resolved through producer ${loggedStack}, whose ` +
            `stored value for ${loggedKey} already carries a {{resolve:...}} expression — ` +
            `the producer is scrubbed and there is nothing wrong with this read.`
        );
        return;
      }
      // null, '' and non-string scalars hold no plaintext; refusing over them could never be
      // cleared.
      if (storedValueCarriesNoPlaintext(stored.stored)) {
        logger.debug(
          `Scrub of ${shownStackName}: ${where} resolved through producer ${loggedStack}, ` +
            `whose stored value for that key carries no ` +
            `text — nothing to redact, so this is not classified as a plaintext producer.`
        );
        return;
      }
      if (!nodeCanRefuse) {
        logger.debug(
          `Scrub of ${shownStackName}: ${where} resolved to a plaintext from unscrubbed ` +
            `producer ${loggedStack}, and this position cannot refuse.`
        );
        return;
      }
      throw plaintextProducerCrossStackReadError(
        origin.prose,
        stackName,
        key,
        path,
        producer.stack,
        producer.key,
        verdict,
        secrets
      );
    };

    const walk = async (v: unknown, path: string, nodeCanRefuse: boolean): Promise<void> => {
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) await walk(v[i], `${path}[${i}]`, nodeCanRefuse);
        return;
      }
      if (v === null || typeof v !== 'object') return;
      const node = v as Record<string, unknown>;
      const key = effectiveIntrinsicKey(node);
      if (key === undefined) {
        for (const [k, val] of Object.entries(node)) {
          await walk(val, path ? `${path}.${k}` : k, nodeCanRefuse);
        }
        return;
      }
      if (key === 'Fn::If') {
        const args = node['Fn::If'];
        if (Array.isArray(args) && args.length === 3) {
          const [conditionName, ifTrue, ifFalse] = args as [unknown, unknown, unknown];
          const selected =
            typeof conditionName === 'string' && context.conditions?.[conditionName] === true
              ? ifTrue
              : ifFalse;
          await walk(selected, `${path}['Fn::If']`, nodeCanRefuse);
          return;
        }
        // Malformed Fn::If: the live branch is unknown, so walk with refusals disarmed.
        await walk(args, `${path}['Fn::If']`, false);
        return;
      }
      if ((CROSS_STACK_INTRINSIC_KEYS as readonly string[]).includes(key)) {
        await readOne(key, node, path, nodeCanRefuse);
        return;
      }
      await walk(node[key], `${path}['${key}']`, nodeCanRefuse);
    };

    await walk(bag, '', canRefuse);
  };
}

export async function bindDefaultedParametersOneByOne(
  resolver: IntrinsicFunctionResolver,
  template: CloudFormationTemplate,
  shownStack: string,
  logger: { debug: (message: string) => void }
): Promise<Record<string, unknown>> {
  const bound = nullPrototypeRecord<unknown>();
  const declared = template.Parameters;
  if (declared === undefined || declared === null || typeof declared !== 'object') return bound;
  for (const [name, definition] of Object.entries(declared)) {
    if (definition === null || typeof definition !== 'object' || !('Default' in definition)) {
      continue;
    }
    // An empty Default stays unbound: bound, it can assemble a nameless ssm-secure reference that
    // refuses the stack.
    const fallback = (definition as { Default?: unknown }).Default;
    if (typeof fallback === 'string' && boundParameterText(fallback) === '') continue;
    try {
      const one = await resolver.resolveParameters(
        { ...template, Parameters: { [name]: definition } },
        undefined,
        { asDeployed: true }
      );
      if (Object.hasOwn(one, name)) bound[name] = one[name];
    } catch (err) {
      logger.debug(
        safeMsg`Parameter ${name} of ${shownStack} left unbound: ${describeAwsFailure(err).detail}`
      );
    }
  }
  return bound;
}
