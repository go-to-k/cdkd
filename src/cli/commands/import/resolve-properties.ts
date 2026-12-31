import { conditionsAssumedFalse } from '../../../deployment/assumed-conditions.js';
import { policyInputs, withResolvedPolicies } from '../../../deployment/resource-policies.js';
import { conditionSectionRefusal } from '../../../deployment/intrinsic-resolver/condition-section-refusals.js';
import { resolvedThroughParameter } from '../../../deployment/secret-redaction/reference-provenance.js';
import { holdsMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { importedReferenceProvenance } from '../../../deployment/reference-provenance-record.js';
import { subTarget } from '../../../utils/sub-target.js';
import { getLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import { stackIdTailOf } from '../../../state/stack-id-tail.js';
import { stackNameResolverFor, stateRecordReader } from '../../../state/nested-stack-name.js';
import {
  isSelectOutOfBounds,
  isSubValueRefusal,
} from '../../../deployment/intrinsic-resolver/string-functions.js';
import {
  IntrinsicFunctionResolver,
  isUnboundTemplateParameter,
} from '../../../deployment/intrinsic-function-resolver.js';
import { maskSecretsInText, redactForState } from '../../../deployment/secret-redaction.js';
import { divergentParameterNames, type DeployedParameters } from '../import-deployed-parameters.js';
import { recordImportConditionVerdicts, type ParentFedParameters } from './nested-noecho.js';
import {
  computeParameterTaint,
  reachableDivergentParameters,
  type ParameterTaint,
} from '../../../analyzer/parameter-dependence.js';
import { displayIdent, displayStackName, safeMsg } from '../../../utils/display-safe.js';
import {
  cdkdRemedy,
  pasteableCommand,
  plainOrDescribed,
  proseQuoted,
} from '../../../utils/pasteable-command.js';
import { logicalIdShown, resourceTypeShown } from '../../../provisioning/composite-id.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { StackState, StateImportEntry, StateOutputReadEntry } from '../../../types/state.js';
import { withReadOnceStateReads } from '../diff-recursive/read-once-backend.js';
import { crossStackReadsForPartialSave } from '../../../deployment/deploy-engine/state-persist.js';
import { stateSecretNameNeedles } from '../../../deployment/secret-name-needles.js';
import {
  countDynamicReferenceOpeners,
  resolveDiscardsNonInertSubtree,
} from './discarded-subtree.js';
import { positionImportedNoEcho } from './noecho-position.js';
import type { NoEchoImportInput } from './noecho-position.js';
import { ObservedBaselineRefusals } from './types.js';
import {
  convertScalars,
  numberParameterText,
  numberSpellings,
} from '../../../deployment/scalar-coerce.js';
import { declaresNoEcho } from '../../../deployment/noecho-declared.js';
import { givenNumberTexts } from '../../../deployment/scalar-spelling.js';

/**
 * Test `'Default' in`, not `!== undefined`: resolveParameters and isUnboundTemplateParameter do,
 * and a mismatch makes the retry throw.
 */
function defaultOnlyParameterTemplate(template: CloudFormationTemplate): CloudFormationTemplate {
  const declared = template.Parameters;
  if (declared === undefined || declared === null || typeof declared !== 'object') {
    return template;
  }
  const defaulted = Object.fromEntries(
    Object.entries(declared).filter(
      ([, definition]) =>
        definition !== null && typeof definition === 'object' && 'Default' in definition
    )
  );
  return { ...template, Parameters: defaulted };
}

/**
 * Run after every import(). Returns ids whose observed baseline must NOT be captured. Over-refuse:
 * a false pass persists a plaintext secret.
 */
export async function resolveImportedProperties(
  stackState: StackState,
  template: CloudFormationTemplate,
  region: string,
  stateBackend: S3StateBackend,
  logger: ReturnType<typeof getLogger>,
  /**
   * Deployed parameters of the source CFn stack. COMPARISON-ONLY: never bind them into the
   * resolve.
   */
  deployedParameters?: DeployedParameters,
  parentFed?: ParentFedParameters
): Promise<ObservedBaselineRefusals> {
  const unsafeObservedBaselineLogicalIds = new ObservedBaselineRefusals();
  unsafeObservedBaselineLogicalIds.hadDeployedParameterSource = deployedParameters !== undefined;
  const entries = Object.entries(stackState.resources ?? {});
  if (entries.length === 0) return unsafeObservedBaselineLogicalIds;

  const resolver = new IntrinsicFunctionResolver(region);

  let parameters: Record<string, unknown> = {};
  let conditions: Record<string, boolean> = {};
  try {
    parameters = await resolver.resolveParameters(template, undefined, { asDeployed: true });
  } catch (err) {
    logger.debug(
      `Template parameter resolution failed during import-time property resolution: ${describeAwsFailure(err).detail} — retrying with the template's 'Default'-carrying parameters only; resources referencing an unbindable parameter will still be skipped per-resource.`
    );
    try {
      parameters = await resolver.resolveParameters(
        defaultOnlyParameterTemplate(template),
        undefined,
        {
          asDeployed: true,
        }
      );
    } catch (defaultsErr) {
      // Never throw here: the AWS import already succeeded, and a throw loses the state write.
      parameters = {};
      logger.debug(
        `'Default'-only template parameter resolution also failed during import-time property resolution: ${describeAwsFailure(defaultsErr).detail} — continuing without parameters; resources referencing them will be skipped per-resource.`
      );
    }
  }
  // Errors here are unmasked because nothing is recorded yet; if a call starts taking
  // recordedSecretValues, mask its error.
  // Import records what an earlier deploy left in AWS, so it evaluates a refused section as before.
  const sectionRefusal = conditionSectionRefusal(template);
  if (sectionRefusal !== undefined) {
    logger.warn(`${sectionRefusal.message} cdkd deploy refuses this template.`);
  }
  try {
    conditions = await resolver.evaluateConditions({
      template,
      resources: stackState.resources,
      parameters,
      evaluateRefusedConditionSection: true,
    });
    recordImportConditionVerdicts(stackState, conditions);
  } catch (err) {
    const message = `Template condition evaluation failed during import-time property resolution: ${describeAwsFailure(err).detail} — continuing without conditions.`;
    if (isSelectOutOfBounds(err) || isSubValueRefusal(err)) logger.warn(message);
    else logger.debug(message);
  }

  // What the deployed stack may hold differently from the values bound above.
  let unproven: ReadonlySet<string> | 'all' = new Set();
  if (deployedParameters !== undefined) {
    try {
      unproven = divergentParameterNames(
        template,
        parameters,
        deployedParameters,
        parentFed?.secret
      );
    } catch {
      unproven = 'all';
    }
  }
  const settledTemplate = await withResolvedPolicies(
    {
      ...template,
      Resources: Object.fromEntries(
        Object.entries(template.Resources ?? {}).filter(
          ([logicalId]) =>
            typeof stackState.resources[logicalId]?.deletionPolicy === 'object' ||
            typeof stackState.resources[logicalId]?.updateReplacePolicy === 'object'
        )
      ),
    },
    (value) => {
      const guessed = [...policyInputs(value, template)].find(
        (name) =>
          name === 'AWS::StackName' ||
          name === 'AWS::StackId' ||
          (Object.hasOwn(template.Parameters ?? {}, name) &&
            (unproven === 'all' || unproven.has(name)))
      );
      if (guessed !== undefined) {
        throw new Error(
          safeMsg`it reads ${displayIdent(guessed)}, whose deployed value may differ`
        );
      }
      return resolver.resolve(value, {
        template,
        resources: stackState.resources,
        parameters,
        conditions,
        stackName: stackState.stackName,
      });
    },
    {
      conditions: {},
      assumedFalse: conditionsAssumedFalse(conditions),
      onUnsettled: (logicalId, attribute, error) => {
        logger.warn(
          safeMsg`${displayIdent(logicalId)}: cdkd could not resolve its ${attribute} (${describeAwsFailure(error).detail}), so the import records Retain. The next cdkd deploy records the resolved value.`
        );
        return 'Retain';
      },
    }
  );
  for (const [logicalId, settled] of Object.entries(settledTemplate.Resources)) {
    const record = stackState.resources[logicalId]!;
    if (typeof record.deletionPolicy === 'object') record.deletionPolicy = settled.DeletionPolicy;
    if (typeof record.updateReplacePolicy === 'object') {
      record.updateReplacePolicy = settled.UpdateReplacePolicy;
    }
  }

  const unboundParameterNames = Object.keys(
    (template.Parameters ?? {}) as Record<string, unknown>
  ).filter((name) => isUnboundTemplateParameter(name, template, parameters));

  let divergentParameters: Set<string> | undefined;
  if (deployedParameters !== undefined) {
    try {
      divergentParameters = reachableDivergentParameters(
        template,
        divergentParameterNames(template, parameters, deployedParameters, parentFed?.secret),
        entries.map(([, resource]) => resource.properties)
      );
    } catch {
      divergentParameters = new Set(Object.keys((template.Parameters ?? {}) as object));
    }
  }
  let parameterTaint: ParameterTaint | undefined;
  if (divergentParameters !== undefined && divergentParameters.size > 0) {
    try {
      parameterTaint = computeParameterTaint(
        template,
        new Map(entries.map(([logicalId, resource]) => [logicalId, resource.properties])),
        divergentParameters
      );
    } catch (err) {
      logger.debug(
        `observed-baseline parameter-dependence walk failed for ${displayStackName(stackState.stackName)}: ${err instanceof Error ? err.name : typeof err} — refusing every baseline in the stack fail-closed.`
      );
      const all = new Set(entries.map(([logicalId]) => logicalId));
      parameterTaint = { refused: all, unclassifiable: all, parametersHit: new Set() };
    }
  }

  const noEchoNames = new Set(parentFed?.secret);
  let numberText: ReadonlyMap<string, string> = new Map();
  try {
    for (const [name, definition] of Object.entries(template.Parameters ?? {})) {
      if (declaresNoEcho(definition)) noEchoNames.add(name);
    }
    numberText = numberParameterText(template, undefined);
  } catch {
    // An unreadable section bound no parameter above, so none has a text to hide.
  }
  const numbers = numberSpellings(noEchoNames, parameters, numberText);
  const recordedImports: StateImportEntry[] = [];
  const recordedOutputReads: StateOutputReadEntry[] = [];
  const allRecordedSecrets = new Map<string, string>();
  const baseContext = {
    template,
    resources: stackState.resources,
    // secretNameSink is print-only; never use the per-resource bag, which decides what is
    // persisted.
    secretNameNeedles: stateSecretNameNeedles(stackState.resources),
    secretNameSink: new Map<string, string>(),
    ...(Object.keys(parameters).length > 0 && { parameters }),
    ...(Object.keys(conditions).length > 0 && { conditions }),
    givenNumberTexts: givenNumberTexts(template, parameters, undefined),
    stateBackend: withReadOnceStateReads(stateBackend),
    stackName: stackState.stackName,
    stackIdTail: () => stackIdTailOf(stackState, stackState.stackName),
    resolvedStackName: stackNameResolverFor(
      stackState.stackName,
      stackState,
      stateRecordReader(stateBackend, region)
    ),
    stackIdOverride: () => stackState?.signalReceiverStackId,
    recordedImports,
    recordedOutputReads,
  };

  const noEchoInputs = new Map<string, NoEchoImportInput>();
  const unresolvedReadSources: ReadSource[] = [];

  for (const [logicalId, resource] of entries) {
    // Per resource, so one's secret cannot rewrite another's literal; outside the try so the catch
    // can mask with it.
    const recordedSecretValues = new Map<string, string>();
    const unresolvedProperties = resource.properties ?? {};
    let threw = false;
    try {
      // Record schema scalar types as deploy does, for drift; a secret-served key stays as
      // resolved, since redaction finds it by its text.
      const resolvedAsWritten = (await resolver.resolve(unresolvedProperties, {
        ...baseContext,
        recordedSecretValues,
      })) as Record<string, unknown>;
      const resolved = (
        await convertScalars(resource.resourceType, resolvedAsWritten, {
          secretCorpora: [recordedSecretValues],
          numberParameters: {
            template: unresolvedProperties,
            text: numberText,
            given: baseContext.givenNumberTexts,
            conditions,
            childSecrets: {
              bag: recordedSecretValues,
              fed: (_child: string, parameter: string) => noEchoNames.has(parameter),
            },
          },
        })
      ).properties;
      // The same-generation claim holds only because this bag was just resolved by the resolver
      // that recorded recordedSecretValues.
      resource.properties =
        recordedSecretValues.size > 0
          ? redactForState(resolved, {
              provenance: 'template-derived',
              secrets: recordedSecretValues,
              source: unresolvedProperties,
              generation: 'same-generation',
            })
          : resolved;
      const provenance = importedReferenceProvenance(
        resource.properties,
        recordedSecretValues,
        resolved
      );
      if (provenance !== undefined) resource.referenceProvenance = provenance;
      // NoEcho is positioned after the loop: a GetAtt consumer resolved before its producer must
      // still see the producer's declaration.
      noEchoInputs.set(logicalId, {
        template: unresolvedProperties,
        resolved,
        attributes: resource.attributes,
        numbers,
      });
    } catch (err) {
      // Mask: resolver and SDK errors can carry decrypted values. Show template text only if
      // plain, and end the line before any command to paste.
      logger.warn(
        `Failed to resolve intrinsics in Properties for imported resource ${logicalIdShown(logicalId)} (${resourceTypeShown(resource.resourceType)}): ${maskSecretsInText(describeAwsFailure(err).detail, recordedSecretValues)}.\n` +
          `State will be written with the raw intrinsic shape, which may cause 'cdkd destroy' to fail on this resource — re-import once every referenced sibling is in state, or remove this resource from state with ${pasteableCommand('cdkd orphan', [{ hole: 'StackPath/Path/To/Resource' }]).command}.` +
          (unboundParameterNames.length > 0
            ? ` This template also declares parameter(s) with no 'Default' that an import cannot bind (${unboundParameterNames.map((name) => plainOrDescribed(name, 'parameter name')).join(', ')}), and 'cdkd import' accepts no parameter values — if this property was built from one of those, re-importing a sibling will not change it: give the parameter a 'Default' in the template and re-import, or correct the recorded properties before the next ${proseQuoted(cdkdRemedy('cdkd deploy'))}.`
            : '')
      );
      threw = true;
      unresolvedReadSources.push({
        label: `resource ${logicalIdShown(logicalId)}`,
        value: unresolvedProperties,
      });
    }
    for (const [plaintext, expression] of recordedSecretValues) {
      allRecordedSecrets.set(plaintext, expression);
    }

    // attributes is an AWS readback: value scan only, no position source. Needed on the throw arm
    // too, so keep it above the refusal's `continue`.
    if (recordedSecretValues.size > 0 && resource.attributes !== undefined) {
      resource.attributes = redactForState(resource.attributes, {
        provenance: 'value-scan',
        secrets: recordedSecretValues,
      });
    }

    // A throw refuses unconditionally: any narrower test based on the bag's contents can persist
    // plaintext.
    const dependsOnDivergent = parameterTaint?.refused.has(logicalId) === true;
    // Record this independently of `threw`: the reason decides whether a later UPDATE may clear
    // the refusal.
    if (dependsOnDivergent) unsafeObservedBaselineLogicalIds.unverifiableParameter.add(logicalId);
    if (threw || dependsOnDivergent) {
      unsafeObservedBaselineLogicalIds.add(logicalId);
      continue;
    }
    const rawOpeners = countDynamicReferenceOpeners(unresolvedProperties);
    const persistedOpeners = countDynamicReferenceOpeners(resource.properties);
    // Own try, fail closed: the walk can overflow the stack, and a throw here loses the state
    // write. Never log the message (template text).
    let discardsNonInertSubtree: boolean;
    try {
      discardsNonInertSubtree = resolveDiscardsNonInertSubtree(
        unresolvedProperties,
        conditions,
        template.Mappings
      );
    } catch (err) {
      logger.debug(
        `observed-baseline discard walk failed for imported ${logicalId} (${resource.resourceType}): ${err instanceof Error ? err.name : typeof err} — refusing the baseline fail-closed.`
      );
      discardsNonInertSubtree = true;
    }
    if (
      rawOpeners === undefined ||
      persistedOpeners === undefined ||
      persistedOpeners < rawOpeners ||
      // The reference is not in the raw bag, so the count above cannot see that it was dropped.
      (resolvedThroughParameter(recordedSecretValues) && holdsMaskLeaf(resource.properties)) ||
      discardsNonInertSubtree
    ) {
      unsafeObservedBaselineLogicalIds.add(logicalId);
    }
  }

  // Log parameter names and counts only, never a bound or deployed value.
  if (parameterTaint !== undefined) {
    const inState = new Set(entries.map(([logicalId]) => logicalId));
    const refusedHere = [...parameterTaint.refused].filter((id) => inState.has(id));
    const unreadable = refusedHere.filter((id) => parameterTaint.unclassifiable.has(id));
    if (refusedHere.length > 0) {
      const named = [...parameterTaint.parametersHit].sort().map((name) => displayIdent(name));
      logger.warn(
        `${refusedHere.length} resource(s) in ${displayStackName(stackState.stackName)} depend, directly or through another resource's attributes, on template parameter(s) ` +
          `whose deployed CloudFormation value could not be proven equal to the template 'Default' 'cdkd import' binds` +
          (named.length > 0 ? ` (${named.join(', ')})` : '') +
          (unreadable.length > 0
            ? ` — ${unreadable.length} of them because their properties could not be checked for such a dependence`
            : '') +
          `. Their recorded properties hold the 'Default', NOT the deployed value, and no observed drift baseline was captured for them by this import ` +
          `(the live value may be a secret this import cannot position a redaction for). Review ${proseQuoted(cdkdRemedy('cdkd diff'))} before the next ${proseQuoted(cdkdRemedy('cdkd deploy'))}.`
      );
    }
  }

  positionImportedNoEcho(
    stackState,
    noEchoInputs,
    template,
    conditions,
    unsafeObservedBaselineLogicalIds,
    logger,
    parentFed?.positioned
  );

  await recordCrossStackReadNodes(
    [...unresolvedReadSources, ...outputReadSources(template, conditions)],
    template,
    conditions,
    resolver,
    baseContext,
    allRecordedSecrets,
    logger
  );
  persistCrossStackReads(stackState, recordedImports, recordedOutputReads, allRecordedSecrets);
  return unsafeObservedBaselineLogicalIds;
}

interface ReadSource {
  label: string;
  value: unknown;
}

function outputReadSources(
  template: CloudFormationTemplate,
  conditions: Record<string, boolean>
): ReadSource[] {
  const outputs = template.Outputs;
  if (outputs === null || typeof outputs !== 'object') return [];
  const sources: ReadSource[] = [];
  for (const [name, output] of Object.entries(outputs)) {
    if (output === null || typeof output !== 'object') continue;
    const condition = (output as { Condition?: unknown }).Condition;
    if (typeof condition === 'string' && conditions[condition] === false) continue;
    sources.push({
      label: `Output ${displayIdent(name)}`,
      value: (output as { Value?: unknown }).Value,
    });
  }
  return sources;
}

/** Resolve node by node: resolving a whole value can throw on an unrelated Ref and lose the read. */
async function recordCrossStackReadNodes(
  sources: readonly ReadSource[],
  template: CloudFormationTemplate,
  conditions: Record<string, boolean>,
  resolver: IntrinsicFunctionResolver,
  baseContext: Parameters<IntrinsicFunctionResolver['resolve']>[1],
  allRecordedSecrets: Map<string, string>,
  logger: ReturnType<typeof getLogger>
): Promise<void> {
  const known = new Set([
    ...Object.keys(baseContext?.resources ?? {}),
    ...Object.keys(template.Parameters ?? {}),
  ]);
  for (const { label, value } of sources) {
    for (const node of crossStackReadNodes(value, conditions)) {
      if (referencedIds(node, conditions).some((id) => !id.startsWith('AWS::') && !known.has(id))) {
        logger.debug(
          safeMsg`A cross-stack read in ${label} was not resolved during import: its argument references a resource this record does not hold.`
        );
        continue;
      }
      const recordedSecretValues = new Map<string, string>();
      try {
        await resolver.resolve(node, { ...baseContext, recordedSecretValues });
      } catch (err) {
        // Error class only: its text can carry a resolved value.
        logger.debug(
          safeMsg`A cross-stack read in ${label} was not resolved during import: ${err instanceof Error ? err.name : typeof err}.`
        );
      }
      for (const [plaintext, expression] of recordedSecretValues) {
        allRecordedSecrets.set(plaintext, expression);
      }
    }
  }
}

const MAX_READ_SCAN_DEPTH = 64;

function crossStackReadNodes(value: unknown, conditions: Record<string, boolean>): unknown[] {
  const nodes: unknown[] = [];
  const walk = (node: unknown, depth: number): void => {
    if (depth > MAX_READ_SCAN_DEPTH || node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    const entries = Object.entries(node);
    if (entries.length === 1) {
      const [key, arg] = entries[0]!;
      if (key === 'Fn::ImportValue' || key === 'Fn::GetStackOutput') {
        nodes.push(node);
        return;
      }
      if (key === 'Fn::If' && Array.isArray(arg) && typeof arg[0] === 'string') {
        const verdict = conditions[arg[0]];
        if (verdict !== false) walk(arg[1], depth + 1);
        if (verdict !== true) walk(arg[2], depth + 1);
        return;
      }
    }
    for (const [, child] of entries) walk(child, depth + 1);
  };
  walk(value, 0);
  return nodes;
}

function referencedIds(value: unknown, conditions: Record<string, boolean>): string[] {
  const targets: string[] = [];
  const walk = (node: unknown, depth: number): void => {
    if (depth > MAX_READ_SCAN_DEPTH || node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    const entries = Object.entries(node);
    if (entries.length === 1) {
      const [key, arg] = entries[0]!;
      if (key === 'Fn::If' && Array.isArray(arg) && typeof arg[0] === 'string') {
        const verdict = conditions[arg[0]];
        if (verdict !== false) walk(arg[1], depth + 1);
        if (verdict !== true) walk(arg[2], depth + 1);
        return;
      }
    }
    for (const [key, child] of entries) {
      if (key === 'Ref' && typeof child === 'string') targets.push(child);
      if (key === 'Fn::GetAtt') {
        const id = Array.isArray(child)
          ? child[0]
          : typeof child === 'string'
            ? child.split('.')[0]
            : undefined;
        if (typeof id === 'string') targets.push(id);
      }
      if (key === 'Fn::Sub') {
        const [body, vars] = Array.isArray(child) ? child : [child, undefined];
        const bound =
          vars !== null && typeof vars === 'object' ? new Set(Object.keys(vars)) : undefined;
        if (typeof body === 'string') {
          for (const m of body.matchAll(/\$\{([^!}][^}]*)\}/g)) {
            const id = subTarget(m[1]!, bound);
            if (id) targets.push(id);
          }
        }
      }
      walk(child, depth + 1);
    }
  };
  walk(value, 0);
  return targets;
}

/**
 * Never drop an entry. Union raw, then redact all, so a plaintext spelling in the previous record
 * is rewritten too.
 */
export function persistCrossStackReads(
  stackState: StackState,
  recordedImports: readonly StateImportEntry[],
  recordedOutputReads: readonly StateOutputReadEntry[],
  secrets: Map<string, string>
): void {
  const redact = (value: string): string =>
    redactForState(value, { provenance: 'value-scan', secrets });
  const reads = crossStackReadsForPartialSave(
    stackState,
    recordedImports,
    recordedOutputReads,
    redact
  );
  if (reads.imports !== undefined) {
    stackState.imports = reads.imports.map((entry) => ({
      ...entry,
      exportName: redact(entry.exportName),
    }));
  }
  if (reads.outputReads !== undefined) {
    stackState.outputReads = reads.outputReads.map((entry) => ({
      ...entry,
      sourceStack: redact(entry.sourceStack),
      outputName: redact(entry.outputName),
    }));
  }
}
