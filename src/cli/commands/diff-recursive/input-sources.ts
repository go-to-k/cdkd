import { digestAsText, recordedDigest } from '../../../deployment/nested-output-digests.js';
import { movedValueReader } from '../../../analyzer/cross-stack-preview.js';
import type { IntrinsicFunctionResolver } from '../../../deployment/intrinsic-function-resolver.js';
import type { ResolverContext } from '../../../deployment/intrinsic-resolver/context.js';
import {
  parameterInputsFor,
  type MaskedInputSources,
} from '../../../deployment/masked-property-fingerprints.js';
import { childTemplateLoader } from '../../../deployment/nested-output-templates.js';
import {
  isSingleDynamicReferenceToken,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import { mayOpenPublicReference } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { stateSecretNameNeedles } from '../../../deployment/secret-name-needles.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { unknownConditionNames } from './parameters-conditions.js';
import { diffPrintingSecrets } from './printing.js';
import type { ComputeStackDiffOptions } from './types.js';

/** How this diff classes and resolves a masked property's inputs, as the deploy does. */
export function diffInputSources({
  template,
  effectiveTemplate,
  mergedParameters,
  unboundParameterNames,
  parameters,
  options,
  conditions,
  resources,
  resolver,
  context,
  printingCorpus,
  liveNamingJudge,
}: {
  template: CloudFormationTemplate;
  effectiveTemplate: CloudFormationTemplate;
  mergedParameters: Record<string, unknown> | undefined;
  unboundParameterNames: ReadonlySet<string> | undefined;
  parameters: Record<string, unknown> | undefined;
  options: ComputeStackDiffOptions;
  conditions: Record<string, boolean> | undefined;
  resources: Record<string, ResourceState>;
  resolver: IntrinsicFunctionResolver;
  /** The rest of each resolution's context. */
  context: Omit<ResolverContext, 'template' | 'resources'>;
  printingCorpus: () => RecordedSecretValues;
  liveNamingJudge: () => Parameters<typeof stateSecretNameNeedles>[1];
}): { nestedChild: boolean; inputSources: MaskedInputSources } {
  const nestedChild = options.previewMaskedInputs !== true;
  const classified = parameterInputsFor({
    template,
    values: mergedParameters,
    ...(unboundParameterNames && { unbound: unboundParameterNames }),
    ...(nestedChild && {
      nestedChild,
      supplied: Object.fromEntries(
        [...(options.parentUnresolvedParameters ?? []), ...Object.keys(parameters ?? {})].map(
          (name) => [name, parameters?.[name]]
        )
      ),
      passedClasses: options.inheritedInputs?.classes,
      passedTexts: options.inheritedInputs?.texts,
    }),
  });
  const inputSources: MaskedInputSources = {
    template: effectiveTemplate,
    parameterInput: classified.parameterInput,
    conditions,
    childTemplate: childTemplateLoader(options.nestedTemplates),
    // Only what a deploy checked: no row of a preview is written by this run.
    nestedOutputText: (logicalId, attribute) => {
      const row = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
      const text = row?.attributes?.[attribute];
      const told =
        typeof text === 'string' &&
        (row?.wholeReferenceOutputs?.includes(attribute) || isSingleDynamicReferenceToken(text));
      return told
        ? { text, changed: false }
        : digestAsText(recordedDigest(row, attribute), undefined);
    },
    resolve: async (node: unknown) => {
      const secrets: RecordedSecretValues = new Map();
      const value = await resolver.resolve(structuredClone(node), {
        ...context,
        recordedSecretValues: secrets,
        // A copy: the resolver adds to it. `secrets` decides, so it must not hold these.
        printingSecrets: diffPrintingSecrets([printingCorpus()]),
        secretNameNeedles: stateSecretNameNeedles(resources, liveNamingJudge()),
        template: effectiveTemplate,
        resources,
        ...(Object.keys(classified.bound).length > 0 && { parameters: classified.bound }),
        ...(conditions && Object.keys(conditions).length > 0 && { conditions }),
      });
      return { value, secrets };
    },
  };
  return { nestedChild, inputSources };
}

/**
 * Whether a value in a nested stack reads a parameter that the deploy moves, or one whose text, or
 * the parent's expression for it, holds a reference to a public value, which nothing here compares.
 */
export function nestedMovedInputReader(
  template: CloudFormationTemplate,
  sources: MaskedInputSources,
  moved: ReadonlySet<string>
): (value: unknown) => boolean {
  const parameters = new Set(moved);
  for (const name of Object.keys(template.Parameters ?? {})) {
    const input = sources.parameterInput(name);
    if (input.kind === 'unknown') continue;
    const passed = input.kind === 'secret' ? (input.outputs?.reads ?? []) : [];
    const texts = JSON.stringify([input.spelled, ...passed.map(({ text }) => text)]);
    // An `Fn::Sub` form without variables holds an empty map.
    if (mayOpenPublicReference(texts.replaceAll('{}', ''), false)) parameters.add(name);
  }
  return movedValueReader({
    changes: new Map(),
    template,
    movedInputs: { parameters, conditions: unknownConditionNames(template, parameters) },
  });
}
