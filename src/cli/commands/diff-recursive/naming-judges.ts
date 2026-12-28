import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { declaresNoEcho } from '../../../deployment/noecho-declared.js';
import { isWholeDynamicReferenceValue } from '../../../deployment/outputs-export-alias.js';
import {
  hasMaskableValues,
  literalSplitDelimitersOf,
  recordLogOnlyParameterValue,
  recordedNoEchoValuesOf,
  unionOfSecretBags,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import {
  namingSecretsWithRecordedNoEcho,
  type StateNamingSecrets,
} from '../../../deployment/secret-name-needles.js';

type Judge = (resources: Readonly<Record<string, ResourceState>>) => StateNamingSecrets;

export function recordNoEchoParameterNeedles(
  template: CloudFormationTemplate,
  parameters: Readonly<Record<string, unknown>> | undefined,
  secrets: RecordedSecretValues,
  splitPieces: RecordedSecretValues,
  numberText: ReadonlyMap<string, string> = new Map()
): void {
  for (const [name, definition] of Object.entries(template.Parameters ?? {})) {
    if (
      declaresNoEcho(definition) &&
      parameters !== undefined &&
      Object.prototype.hasOwnProperty.call(parameters, name) &&
      !isWholeDynamicReferenceValue(parameters[name])
    ) {
      recordLogOnlyParameterValue(secrets, parameters[name]);
      recordLogOnlyParameterValue(secrets, numberText.get(name));
      // Only the delimiters of a Split that reads THIS value: another's would over-mask its text.
      const splitDelimiters = literalSplitDelimitersOf(template, new Set([name]));
      recordLogOnlyParameterValue(splitPieces, parameters[name], splitDelimiters);
      recordLogOnlyParameterValue(splitPieces, numberText.get(name), splitDelimiters);
    }
  }
}

/** Which values make a resource's name secret: what its record holds, beside the bound ones. */
export function namingJudges({
  template,
  parameters,
  conditions,
  values,
  growing,
}: {
  template: CloudFormationTemplate;
  parameters: ReadonlySet<string>;
  conditions: Readonly<Record<string, boolean>> | undefined;
  values: RecordedSecretValues;
  growing: RecordedSecretValues;
}): {
  noEchoJudge: Judge;
  liveNamingJudge: (
    ...args: Parameters<Judge>
  ) => (logicalId: string) => RecordedSecretValues | undefined;
} {
  const namingTemplateResources = (template.Resources ?? {}) as Record<
    string,
    { Type?: unknown; Properties?: unknown } | undefined
  >;
  const recordedNamingValues = (
    resources: Readonly<Record<string, ResourceState>>,
    logicalId: string
  ): RecordedSecretValues | undefined => {
    const record = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
    const templateResource = Object.hasOwn(namingTemplateResources, logicalId)
      ? namingTemplateResources[logicalId]
      : undefined;
    const bag = recordedNoEchoValuesOf(
      templateResource?.Type === record?.resourceType ? templateResource?.Properties : undefined,
      record,
      parameters,
      conditions
    );
    return hasMaskableValues(bag) ? bag : undefined;
  };
  const noEchoJudge = (
    resources: Readonly<Record<string, ResourceState>>
  ): ((logicalId: string) => RecordedSecretValues | undefined) =>
    namingSecretsWithRecordedNoEcho(values, (logicalId) =>
      recordedNamingValues(resources, logicalId)
    );
  // `growing` grows mid-walk, so memoize only the record's stored values and take the union
  // per call.
  const liveNamingJudge = (
    resources: Readonly<Record<string, ResourceState>>
  ): ((logicalId: string) => RecordedSecretValues | undefined) => {
    const memo = new Map<string, { record: unknown; bag: RecordedSecretValues | undefined }>();
    return (logicalId) => {
      const record = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
      let hit = memo.get(logicalId);
      if (hit === undefined || hit.record !== record) {
        hit = { record, bag: recordedNamingValues(resources, logicalId) };
        memo.set(logicalId, hit);
      }
      const stored = hit.bag;
      return stored === undefined ? growing : unionOfSecretBags([growing, stored]);
    };
  };
  return { noEchoJudge, liveNamingJudge };
}
