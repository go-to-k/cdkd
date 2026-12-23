import { warnOfRefusal } from '../../../utils/log-warning-sink.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceState, StackState } from '../../../types/state.js';
import {
  maskSecretsInText,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import {
  type StateNamingSecrets,
  orphanRecordsPrintingBag,
  storedSecretNameNeedles,
} from '../../../deployment/secret-name-needles.js';
import {
  malformedOrphanRecordsWarning,
  malformedResourcePropertiesWarning,
  deployRefusesOrphanRowsReason,
  malformedOrphanRowsKeptWarning,
  isReadableOrphanRecord,
  previewableOrphanRecords,
  unpreviewableOrphanRecords,
  repairMalformedResourcePropertiesForReadOnly,
} from '../../../state/malformed-resources-bag.js';
import { logger } from './logger.js';
import type { ComputeStackDiffOptions } from './types.js';
import {
  type ConditionScope,
  type KeyedRefusal,
  deployRefusesPropertiesReason,
  deployRefusesDroppedOrphanRowsReason,
  partitionByCondition,
  unsettledConditionOf,
} from './refusals.js';

export async function previewOrphanSplice({
  currentState,
  options,
  effectiveTemplate,
  stackName,
  region,
  noEchoJudge,
  stateNames,
  setHealResources,
  scope,
}: {
  currentState: StackState;
  options: ComputeStackDiffOptions;
  effectiveTemplate: CloudFormationTemplate;
  stackName: string;
  region: string;
  noEchoJudge: (resources: Readonly<Record<string, ResourceState>>) => StateNamingSecrets;
  stateNames: RecordedSecretValues;
  setHealResources: (resources: Readonly<Record<string, ResourceState>>) => void;
  scope: ConditionScope;
}) {
  // Splice into a copy: this preview must not mutate the caller's state.
  let adoptedOrphans: string[] = [];
  let adoptedRecords: Record<string, ResourceState> = {};
  let blocking: string[] = [];
  let refusalWarnings: string[] = [];
  const deployRefusals: string[] = [];
  let stateForDiff = currentState;
  const unreadableOrphans: Array<string | null> = [];
  if (currentState.orphans?.length && options.previewOrphanAdoption) {
    // Drop records planOrphanAdoption cannot take (null, no usable `state`, bad or shared
    // `logicalId`) before the preview; torn-`properties` rows stay.
    for (const id of unpreviewableOrphanRecords(currentState)) unreadableOrphans.push(id);
    const readableOrphans = previewableOrphanRecords(currentState);
    if (unreadableOrphans.length > 0) {
      warnOfRefusal(
        logger,
        stackName,
        malformedOrphanRecordsWarning(
          stackName,
          region,
          unreadableOrphans.map((id) => id ?? ''),
          false,
          options.refusalRecovery
        )
      );
      deployRefusals.push(deployRefusesDroppedOrphanRowsReason(unreadableOrphans));
    }
    let reportedByTheAdoptedPropertiesArm: readonly string[] = [];
    // Plan each condition-unsettled record alone so its refusals keep their logical id.
    const hedgedOn = (record: (typeof readableOrphans)[number]): string | undefined =>
      typeof record.logicalId === 'string'
        ? unsettledConditionOf(scope, record.logicalId)
        : undefined;
    const parts: Array<readonly [string | undefined, typeof readableOrphans]> = [
      [undefined, readableOrphans.filter((record) => hedgedOn(record) === undefined)],
      ...readableOrphans
        .filter((record) => hedgedOn(record) !== undefined)
        .map((record) => [record.logicalId, [record]] as [string, typeof readableOrphans]),
    ];
    const refused: KeyedRefusal[] = [];
    for (const [logicalId, orphans] of parts) {
      const part = await options.previewOrphanAdoption(
        { ...currentState, orphans },
        effectiveTemplate,
        stackName,
        region
      );
      adoptedRecords = { ...adoptedRecords, ...part.adopted };
      for (const reason of part.refusals) refused.push([logicalId, reason]);
    }
    const plan = { adopted: adoptedRecords };
    adoptedOrphans = Object.keys(plan.adopted);
    const orphanNames = orphanRecordsPrintingBag(readableOrphans);
    const partitioned = partitionByCondition(
      refused.map(([id, reason]) => [id, maskSecretsInText(reason, orphanNames)] as const),
      scope
    );
    blocking = partitioned.blocking;
    refusalWarnings = partitioned.warnings;
    if (adoptedOrphans.length > 0) {
      stateForDiff = {
        ...currentState,
        resources: { ...currentState.resources, ...plan.adopted },
      };
      setHealResources(stateForDiff.resources);
      // Adopted records come from `state.orphans`, which the load never repaired, so repair their
      // properties here.
      const tornAdopted = repairMalformedResourcePropertiesForReadOnly(stateForDiff);
      reportedByTheAdoptedPropertiesArm = tornAdopted;
      if (tornAdopted.length > 0) {
        warnOfRefusal(
          logger,
          stackName,
          malformedResourcePropertiesWarning(
            stackName,
            region,
            tornAdopted,
            options.refusalRecovery
          )
        );
        // Keep these apart from `blocking`: deploy refusals apply to the top-level stack only.
        const settledTorn = tornAdopted.filter(
          (id) => unsettledConditionOf(scope, id) === undefined
        );
        if (settledTorn.length > 0) deployRefusals.push(deployRefusesPropertiesReason(settledTorn));
        refusalWarnings.push(
          ...partitionByCondition(
            tornAdopted
              .filter((id) => !settledTorn.includes(id))
              .map((id) => [id, deployRefusesPropertiesReason([id])] as const),
            scope
          ).warnings
        );
      }
      storedSecretNameNeedles(
        stateForDiff.resources,
        noEchoJudge(stateForDiff.resources),
        stateNames,
        currentState.outputs
      );
    }

    // Exclude rows the adopted-properties arm already reported, so one row is not counted as two
    // refusals.
    const alreadyReported = new Set(reportedByTheAdoptedPropertiesArm);
    const previewedRowsTheDeployRefuses = readableOrphans
      .filter((record) => !isReadableOrphanRecord(record))
      .map((record) => (record as { logicalId: string }).logicalId)
      .filter((logicalId) => !alreadyReported.has(logicalId));
    if (previewedRowsTheDeployRefuses.length > 0) {
      // Warn at every node, even where the refusal reason is top-level only.
      warnOfRefusal(
        logger,
        stackName,
        malformedOrphanRowsKeptWarning(
          stackName,
          region,
          previewedRowsTheDeployRefuses,
          options.refusalRecovery
        )
      );
      deployRefusals.push(deployRefusesOrphanRowsReason(previewedRowsTheDeployRefuses));
    }
  }
  return {
    adoptedOrphans,
    adoptedRecords,
    blocking,
    refusalWarnings,
    deployRefusals,
    stateForDiff,
    unreadableOrphans,
  };
}
