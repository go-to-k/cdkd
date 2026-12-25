import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import {
  hasMaskableValues,
  recordedNoEchoValuesOf,
  unionOfSecretBags,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import { namingSecretsWithRecordedNoEcho } from '../../../deployment/secret-name-needles.js';

type NamingJudge = (
  resources: Readonly<Record<string, ResourceState>>
) => (logicalId: string) => RecordedSecretValues | undefined;

/** Which secrets a resource's name may hold: this run's, and those its own record names. */
export function namingJudges(input: {
  template: CloudFormationTemplate;
  noEchoParameters: ReadonlySet<string>;
  conditions: Record<string, boolean> | undefined;
  stillUnknown: readonly string[];
  /** Taken before the walk. */
  noEchoJudgeValues: RecordedSecretValues;
  /** Grows during the walk. */
  diffSecrets: RecordedSecretValues;
}): {
  noEchoJudge: NamingJudge;
  liveNamingJudge: NamingJudge;
  namingConditions: Record<string, boolean> | undefined;
} {
  const { template, noEchoParameters, conditions, stillUnknown, noEchoJudgeValues, diffSecrets } =
    input;
  const namingConditions =
    conditions === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(conditions).filter(([name]) => !stillUnknown.includes(name))
        );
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
      noEchoParameters,
      namingConditions
    );
    return hasMaskableValues(bag) ? bag : undefined;
  };
  const noEchoJudge = (
    resources: Readonly<Record<string, ResourceState>>
  ): ((logicalId: string) => RecordedSecretValues | undefined) =>
    namingSecretsWithRecordedNoEcho(noEchoJudgeValues, (logicalId) =>
      recordedNamingValues(resources, logicalId)
    );
  // `diffSecrets` grows mid-walk, so memoize only the record's stored values and take the union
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
      return stored === undefined ? diffSecrets : unionOfSecretBags([diffSecrets, stored]);
    };
  };
  return { noEchoJudge, liveNamingJudge, namingConditions };
}
