import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { hasNoCloudControlHandlers } from '../../../provisioning/unsupported-types.js';
import { ccBrokenReason } from '../../../provisioning/provider-registry.js';
import { lostChildActions, survivesParent } from '../../child-of-recreated-parent.js';
import { shownType } from '../../recreate-target-readers.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { withPropertiesMarksOf } from '../record-shape.js';
import { settleReportedCreates } from './helpers.js';
import { stampOwnUpdateMarks } from './own-update-marks.js';
import type { DeployRun } from './run.js';

export async function settleFailedDeployRecords(run: DeployRun): Promise<void> {
  const {
    engine,
    template,
    conditions,
    newResources,
    completedOperations,
    failedOperations,
    reportedCreatesToSettle,
  } = run;
  // Before every save, forget lost children this deploy did not write back, or later deploys diff
  // them as unchanged and never re-create them.
  const written = new Set([
    ...engine.replacementRun.restoredLostChildren,
    ...completedOperations.map((op) => op.logicalId),
  ]);
  for (const logicalId of engine.replacementRun.updatesThatSentNothing) written.delete(logicalId);
  // Apply last: an attempted child may be live in AWS and keeps its record, unless its provider
  // reported it sent nothing.
  const attempted = new Set(
    failedOperations
      .filter(
        (op) =>
          op.attemptedProperties !== undefined &&
          !engine.replacementRun.updatesThatSentNothing.has(op.logicalId)
      )
      .map((op) => op.logicalId)
  );
  const recoveryFlagFor = (
    logicalId: string,
    record: { resourceType: string; provisionedBy?: string | undefined }
  ): string | undefined => {
    const type = record.resourceType;
    if (record.provisionedBy === 'cc-api') {
      return engine.providerRegistry.getProviderType?.(type) === 'sdk'
        ? safeMsg`--recreate-via-sdk-provider ${logicalId} (adding the --prefer-sdk-route the refusal names, if it is refused over a property the SDK provider does not cover)`
        : undefined;
    }
    const noCcRoute =
      hasNoCloudControlHandlers(type) ||
      engine.providerRegistry.ccRouteUnavailableReason?.(type) !== undefined ||
      ccBrokenReason(type) !== undefined;
    return noCcRoute
      ? undefined
      : safeMsg`--recreate-via-cc-api ${logicalId} (which moves it to Cloud Control)`;
  };
  for (const lost of lostChildActions({
    templateResources: template.Resources ?? {},
    records: newResources,
    recreatedUnderSameId: engine.replacementRun.recreatedUnderSameId,
    written,
    conditions,
  })) {
    const record = newResources[lost.logicalId]!;
    const childType = shownType(record.resourceType);
    // Recovery flags offered here must be ones validate.ts accepts for this record.
    const recovery = recoveryFlagFor(lost.logicalId, record);
    // Keep the record only if a recovery flag exists, else a possibly-missing Deny could never be
    // restored.
    if (
      attempted.has(lost.logicalId) &&
      recovery !== undefined &&
      !survivesParent(record.resourceType)
    ) {
      engine.logger.warn(
        safeMsg`  ⚠ ${lost.logicalId} (${childType}) went with a resource this deploy re-created under the same id; restoring it failed, and its state record is kept because the write may have reached AWS. If it is missing there, re-run the deploy with `.concat(
          recovery,
          ' to write it again.'
        )
      );
      continue;
    }
    const parentPhysicalId = displayPhysicalId(
      newResources[lost.parent]?.resourceType,
      newResources[lost.parent]?.physicalId
    );
    const parentShown =
      parentPhysicalId !== undefined && parentPhysicalId !== ''
        ? safeMsg`${lost.parent} (${parentPhysicalId})`
        : safeMsg`${lost.parent}`;
    const mayStillBeLive = attempted.has(lost.logicalId)
      ? safeMsg` Its write may still be on `.concat(
          parentShown,
          safeMsg`: if ${lost.logicalId} is removed from the template before the next deploy, remove it from that resource by hand.`
        )
      : '';
    if (lost.action === 'forget' && mayStillBeLive !== '') {
      Reflect.deleteProperty(newResources, lost.logicalId);
      engine.logger.warn(
        safeMsg`  ⚠ ${lost.logicalId} (${childType}) went with a resource this deploy re-created under the same id, and restoring it failed: its state record is dropped, so the next deploy creates it again.`.concat(
          mayStillBeLive
        )
      );
    } else if (lost.action === 'forget') {
      Reflect.deleteProperty(newResources, lost.logicalId);
      engine.logger.warn(
        safeMsg`  ⚠ ${lost.logicalId} (${childType}) went with a resource this deploy re-created under the same id, and the deploy failed before restoring it: it is gone from AWS and the resource runs without it until the next deploy, which creates it again (its state record is dropped).`
      );
    } else if (survivesParent(record.resourceType)) {
      newResources[lost.logicalId] = {
        ...record,
        // withPropertiesMarksOf keeps the bag's redaction marks on the copy.
        properties: withPropertiesMarksOf(record.properties, {
          ...record.properties,
          ...lost.trimmed,
        }),
      };
      const lists = Object.keys(lost.trimmed).join(' / ');
      engine.logger.warn(
        safeMsg`  ⚠ ${lost.logicalId} (${childType}) lost its attachment to a resource this deploy re-created under the same name, and the deploy failed before attaching it again: its record keeps only the attachments that survived, so the next deploy attaches it again.`.concat(
          attempted.has(lost.logicalId)
            ? safeMsg` Its attach may already have landed on `.concat(
                parentShown,
                safeMsg`: if ${lost.logicalId}'s ${lists} stops naming it before the next deploy, nothing will detach it, so detach it by hand.`
              )
            : ''
        )
      );
    } else {
      newResources[lost.logicalId] = {
        ...record,
        properties: withPropertiesMarksOf(record.properties, {
          ...record.properties,
          ...lost.trimmed,
        }),
      };
      engine.logger.warn(
        safeMsg`  ⚠ ${lost.logicalId} (${childType}) was removed from a resource this deploy re-created under the same id, and the deploy failed before writing it again: the next deploy writes it there again (its record keeps only the holders it is still on).`.concat(
          mayStillBeLive
        )
      );
    }
  }

  // Run as late as possible before the first save, to catch late reports from abandoned provider
  // calls.
  await settleReportedCreates(engine, template, failedOperations, reportedCreatesToSettle);
  // Must run after recordUnsettledMarks and before every journal write of the failure.
  stampOwnUpdateMarks(engine, failedOperations);
}
