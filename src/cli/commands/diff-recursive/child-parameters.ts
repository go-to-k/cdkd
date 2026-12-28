import { nullPrototypeRecord } from '../../../utils/own-keys.js';
import type { CloudFormationTemplate, TemplateResource } from '../../../types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../types/state.js';
import {
  AWS_NO_VALUE,
  IntrinsicFunctionResolver,
} from '../../../deployment/intrinsic-function-resolver.js';
import type { ProducerLookup } from '../../../deployment/intrinsic-resolver/cdk-cross-account-ref.js';
import {
  dynamicReferenceTokens,
  hasMaskableValues,
  printingCorpusOf,
  recordLogOnlyValue,
  type RecordedSecretValues,
  readsNoEchoSource,
} from '../../../deployment/secret-redaction.js';
import {
  type StateNamingSecrets,
  secretNamePrintingBags,
  stateSecretNameNeedles,
} from '../../../deployment/secret-name-needles.js';
import { declaresNoEcho } from '../../../deployment/noecho-declared.js';
import { holdsMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { withPrintingSecrets } from '../../../deployment/resource-secrets-scope.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { StaleAttributeHealer } from '../../../deployment/stale-attribute-heal.js';
import type { SecretTokensByParameter, NodeTrust } from './types.js';
import { standInTokensOf } from './printing.js';
import { collectRefTargets, isScalarList } from './parameters-conditions.js';
import { rowValueTrusted } from './trust.js';
import { stackIdTailOf } from '../../../state/stack-id-tail.js';
import {
  previewStackNameResolverFor,
  stateRecordReader,
} from '../../../state/nested-stack-name.js';
import type { SsmWriteLookup } from '../../../deployment/intrinsic-resolver/previewed-ssm.js';
import type { CrossStackPreview } from '../../../analyzer/cross-stack-preview.js';
import type { ResolverContext } from '../../../deployment/intrinsic-resolver/context.js';
import { heldVersionSources, holdVersion } from '../../../deployment/same-content-versions.js';
import { nestedRowParametersByName } from '../../../deployment/secret-redaction/nested-row-parameters.js';
import { nestedStackNumberTexts } from '../../../deployment/scalar-coerce.js';

export function noEchoFedChildParameters(
  parentStackRow: { Properties?: Record<string, unknown> },
  parentNoEchoParameters: ReadonlySet<string>,
  parentConditions: Record<string, boolean> | undefined,
  parentResources: Record<string, ResourceState>
): Set<string> {
  const fed = new Set<string>();
  const rawParams = nestedRowParametersByName(
    parentStackRow.Properties?.['Parameters'],
    parentConditions
  );
  if (rawParams === undefined) return fed;
  for (const [name, value] of Object.entries(rawParams)) {
    if (
      readsNoEchoSource(value, {
        parameters: parentNoEchoParameters,
        attributeIsNoEcho: (logicalId, attribute) => {
          const names = (
            Object.hasOwn(parentResources, logicalId) ? parentResources[logicalId] : undefined
          )?.noEchoAttributeNames as unknown;
          return Array.isArray(names) && names.includes(attribute);
        },
        ...(parentConditions !== undefined && { conditions: parentConditions }),
      })
    ) {
      fed.add(name);
    }
  }
  return fed;
}

export function childParametersReading(
  parentStackRow: TemplateResource,
  reads: (value: unknown) => boolean
): Set<string> {
  const rawParams = nestedRowParametersByName(parentStackRow.Properties?.['Parameters']);
  if (rawParams === undefined) return new Set();
  return new Set(
    Object.entries(rawParams)
      .filter(([, value]) => reads(value))
      .map(([name]) => name)
  );
}

export function passedParameter(parentStackRow: TemplateResource, name: string): unknown {
  const passed = nestedRowParametersByName(parentStackRow.Properties?.['Parameters']);
  return passed !== undefined && Object.hasOwn(passed, name) ? passed[name] : undefined;
}

/** Compared by the parent's own diff, whose values are masked: a masked side counts as changed. */
export function changedChildParameters(change: ResourceChange | undefined): Set<string> {
  const changed = new Set<string>();
  for (const { path, oldValue, newValue } of change?.propertyChanges ?? []) {
    if (path !== 'Parameters') continue;
    const before = (oldValue ?? {}) as Record<string, unknown>;
    const after = (newValue ?? {}) as Record<string, unknown>;
    for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (
        holdsMaskLeaf(after[name]) ||
        JSON.stringify(before[name]) !== JSON.stringify(after[name])
      ) {
        changed.add(name);
      }
    }
  }
  return changed;
}

/** List values are joined on `,`; must stay in sync with NestedStackProvider.extractParameters. */
export async function resolveChildStackParameters(
  parentStackRow: TemplateResource,
  parentTemplate: CloudFormationTemplate,
  parentState: StackState,
  region: string,
  parentStackName: string,
  stateBackend: S3StateBackend,
  parentParameters: Record<string, unknown> | undefined,
  parentConditions: Record<string, boolean> | undefined,
  cfnFallback?: boolean,
  printingSecrets?: RecordedSecretValues,
  attributeHealer?: StaleAttributeHealer,
  unresolvedKeys?: Set<string>,
  trust?: NodeTrust,
  derivedNameSink?: RecordedSecretValues,
  producerLookup?: ProducerLookup,
  consumerAccount?: string,
  secretTokens?: {
    inherited: SecretTokensByParameter | undefined;
    child: Map<string, ReadonlySet<string>>;
  },
  crossStackPreview?: CrossStackPreview,
  movedKeys?: Set<string>,
  asEarlier?: true,
  previewedSsm?: SsmWriteLookup,
  /** The parent's Number parameter texts, which the child gets as the deploy hands them. */
  numberText?: ReadonlyMap<string, string>,
  /** This stack's NoEcho-held parameters: a text passed from one is masked in `printingSecrets`. */
  noEchoParameters?: ReadonlySet<string>,
  /** What `Fn::Join` / `Fn::Sub` write for the parent's Number parameters; absent as an earlier cdkd. */
  givenTexts?: ReadonlyMap<string, string | readonly string[]>
): Promise<Record<string, unknown>> {
  const rawParams = nestedRowParametersByName(parentStackRow.Properties?.['Parameters']);
  if (rawParams === undefined) return {};
  const inheritedStandIns = standInTokensOf(secretTokens?.inherited);
  const resolver = new IntrinsicFunctionResolver(region, {
    cfnFallback: cfnFallback ?? true,
    ...(producerLookup && { producerLookup }),
    ...(consumerAccount && { consumerAccount }),
    ...(previewedSsm && { previewedSsm }),
  });
  const rowId = Object.keys(parentTemplate.Resources ?? {}).find(
    (id) => parentTemplate.Resources[id] === parentStackRow
  );
  const recorded: unknown =
    rowId === undefined ? undefined : parentState.resources?.[rowId]?.properties?.['Parameters'];
  const recordedParameters = (
    recorded !== null && typeof recorded === 'object' ? recorded : {}
  ) as Record<string, unknown>;
  const versionSources = heldVersionSources(parentState.resources);
  const resolvedStackName = previewStackNameResolverFor(
    parentStackName,
    parentState,
    stateRecordReader(stateBackend, region)
  );
  const noEchoPrinting = noEchoPrintingBag(parentTemplate, parentParameters, printingSecrets);
  const resolved: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(rawParams)) {
    if (trust === undefined || !rowValueTrusted(value, parentState, parentConditions, trust)) {
      unresolvedKeys?.add(name);
    }
    // Tracked per row key: the same token spelling passed as text by another key is not a secret
    // there.
    const skippedSecretReferences = new Set<string>();
    try {
      const context: ResolverContext = {
        template: parentTemplate,
        resources: parentState.resources,
        secretNameNeedles: stateSecretNameNeedles(parentState.resources),
        secretNameSink: derivedNameSink ?? new Map(),
        stateBackend,
        stackName: parentStackName,
        ...(crossStackPreview && { crossStackPreview }),
        stackIdTail: () => stackIdTailOf(parentState, parentStackName),
        resolvedStackName,
        stackIdOverride: () => parentState?.signalReceiverStackId,
        bestEffort: true,
        ...(parentParameters && { parameters: parentParameters }),
        ...(parentConditions && { conditions: parentConditions }),
        ...(givenTexts !== undefined && givenTexts.size > 0 && { givenNumberTexts: givenTexts }),
        ...(printingSecrets &&
          hasMaskableValues(printingSecrets) && { inheritedSecrets: printingSecrets }),
        // Secret dynamic references stay unresolved, or the diff prints plaintext; child state
        // also stores the expressions.
        skipDynamicReferences: true,
        ...(noEchoPrinting && { printingSecrets: noEchoPrinting }),
        ...(asEarlier && { keepHeldText: 'as-sent' as const }),
        skippedSecretReferences,
        ...(inheritedStandIns && { secretStandInTokens: inheritedStandIns }),
        ...(attributeHealer && { attributeHealer }),
      };
      const resolvedValue = await holdVersion(
        value,
        await resolver.resolve(value, context),
        recordedParameters[name],
        versionSources,
        (one) => resolver.resolve(one, context)
      );
      if (resolvedValue === AWS_NO_VALUE) continue;
      const childValue = isScalarList(resolvedValue)
        ? resolvedValue.map((element) => String(element)).join(',')
        : resolvedValue;
      resolved[name] = childValue;
      if (secretTokens !== undefined && typeof childValue === 'string') {
        // Pass an inherited token on only from a value that `Ref`s its parameter, never for the
        // same text from elsewhere.
        const refs = new Set<string>();
        collectRefTargets(value, refs);
        const tokens = new Set<string>();
        for (const token of dynamicReferenceTokens(childValue)) {
          if (
            skippedSecretReferences.has(token) ||
            [...refs].some((ref) => secretTokens.inherited?.get(ref)?.has(token) === true)
          ) {
            tokens.add(token);
          }
        }
        if (tokens.size > 0) secretTokens.child.set(name, tokens);
      }
    } catch {
      unresolvedKeys?.add(name);
      movedKeys?.add(name);
    }
  }
  return nestedStackNumberTexts(
    resolved,
    parentStackRow.Properties?.['Parameters'],
    numberText,
    parentConditions,
    printingSecrets &&
      noEchoParameters && {
        bag: printingSecrets,
        fed: (_child, parameter) => noEchoParameters.has(parameter),
      }
  ) as Record<string, unknown>;
}

/**
 * Print-only: the values the row's `NoEcho` parameters hold, and the secrets this stack inherited,
 * so a piece cut from one is masked.
 */
function noEchoPrintingBag(
  template: CloudFormationTemplate,
  parameters: Record<string, unknown> | undefined,
  inherited: RecordedSecretValues | undefined
): RecordedSecretValues | undefined {
  const bag: RecordedSecretValues = new Map();
  for (const plaintext of inherited === undefined ? [] : printingCorpusOf(inherited).keys()) {
    if (plaintext !== '') recordLogOnlyValue(bag, plaintext);
  }
  for (const [name, definition] of Object.entries(template.Parameters ?? {})) {
    if (
      !declaresNoEcho(definition) ||
      parameters === undefined ||
      !Object.hasOwn(parameters, name)
    ) {
      continue;
    }
    const value = parameters[name];
    for (const text of Array.isArray(value) ? value : [value]) {
      if (typeof text === 'string' && text !== '') recordLogOnlyValue(bag, text);
    }
  }
  return hasMaskableValues(bag) ? bag : undefined;
}

export function recordedTemplateResources(
  template: CloudFormationTemplate,
  state: StackState
): Record<string, unknown> {
  const recorded: Record<string, unknown> = nullPrototypeRecord<unknown>();
  const resources: unknown = template.Resources;
  const stateResources: unknown = state.resources;
  if (
    resources === null ||
    typeof resources !== 'object' ||
    stateResources === null ||
    typeof stateResources !== 'object'
  ) {
    return recorded;
  }
  for (const [logicalId, resource] of Object.entries(resources)) {
    if (Object.prototype.hasOwnProperty.call(stateResources, logicalId)) {
      recorded[logicalId] = resource;
    }
  }
  return recorded;
}

export function healerUnderRecordPrintingBag(
  healer: StaleAttributeHealer,
  resources: () => Readonly<Record<string, ResourceState>>,
  namingSecrets?: (resources: Readonly<Record<string, ResourceState>>) => StateNamingSecrets
): StaleAttributeHealer {
  let judged:
    | {
        readonly map: Readonly<Record<string, ResourceState>>;
        readonly bagOf: (logicalId: string) => RecordedSecretValues;
      }
    | undefined;
  const bagFor = (logicalId: string, resource: ResourceState): RecordedSecretValues => {
    const map = resources();
    if (!Object.hasOwn(map, logicalId) || map[logicalId] !== resource) {
      const withSelf = { ...map, [logicalId]: resource };
      return secretNamePrintingBags(withSelf, namingSecrets?.(withSelf))(logicalId);
    }
    if (judged?.map !== map) {
      judged = { map, bagOf: secretNamePrintingBags(map, namingSecrets?.(map)) };
    }
    return judged.bagOf(logicalId);
  };
  const readProperties = healer.readProperties;
  return Object.assign(
    (logicalId: string, resource: ResourceState) =>
      withPrintingSecrets(bagFor(logicalId, resource), () => healer(logicalId, resource)),
    healer,
    readProperties === undefined
      ? {}
      : {
          readProperties: (logicalId: string, resource: ResourceState) =>
            withPrintingSecrets(bagFor(logicalId, resource), () =>
              readProperties(logicalId, resource)
            ),
        }
  );
}
