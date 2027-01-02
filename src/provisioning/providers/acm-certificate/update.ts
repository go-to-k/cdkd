import type { ACMCertificateProvider } from '../acm-certificate-provider.js';
import {
  AddTagsToCertificateCommand,
  RemoveTagsFromCertificateCommand,
  UpdateCertificateOptionsCommand,
  type CertificateOptions,
} from '@aws-sdk/client-acm';
import { safeStringify } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { planTagDiff, tagPlanWarning, refuseMalformedDesiredTags } from '../../tag-list.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { unchangedBehindSecretReference } from '../../secret-reference-immutable.js';
import { namesSameCreateTimeValue } from '../../../analyzer/replacement-rules/declared-defaults.js';
import { withRemovalDefaults } from '../../update-removal.js';
import { replacedDeleteFailureVerdict } from '../../../deployment/rollback-executor/replaced-survivor.js';
import { certificateInUseByName, isCertificateInUseError } from './shared.js';
import { isDriftRevert, revertReplacementRefusal } from '../../revert-no-replace.js';

function sameNamesWithDomain(properties: Record<string, unknown>): string {
  const sans = properties['SubjectAlternativeNames'];
  const names = new Set<unknown>(Array.isArray(sans) ? sans : sans === undefined ? [] : [sans]);
  names.add(properties['DomainName']);
  return JSON.stringify([...names].map((n) => JSON.stringify(n)).sort());
}

export async function update(
  this: ACMCertificateProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating ACM certificate ${logicalId}: ${physicalId}`);
  properties = withRemovalDefaults(
    this.removalDefaults,
    resourceType,
    properties,
    previousProperties,
    context
  );
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

  const immutableFields = [
    'DomainName',
    'ValidationMethod',
    'SubjectAlternativeNames',
    'DomainValidationOptions',
    'CertificateAuthorityArn',
    'CertificateExport',
    'KeyAlgorithm',
    'RootHierarchyType',
    'CertificateUsage',
  ] as const;
  // Secret-derived values arrive resolved but recorded as {{resolve:}} references; that difference
  // must not replace the certificate.
  let changedImmutable: (typeof immutableFields)[number] | undefined;
  for (const k of immutableFields) {
    if (JSON.stringify(properties[k]) === JSON.stringify(previousProperties[k])) continue;
    if (namesSameCreateTimeValue(resourceType, k, previousProperties[k], properties[k])) continue;
    // ACM lists DomainName among the SANs it reports, so on a revert that echo alone is no change.
    if (
      k === 'SubjectAlternativeNames' &&
      isDriftRevert(context) &&
      sameNamesWithDomain(properties) === sameNamesWithDomain(previousProperties)
    ) {
      continue;
    }
    if (
      k === 'CertificateExport' &&
      (properties[k] ?? 'DISABLED') === (previousProperties[k] ?? 'DISABLED')
    ) {
      continue;
    }
    if (
      k === 'CertificateUsage' &&
      (properties[k] ?? 'CLIENT_AND_SERVER_AUTH') ===
        (previousProperties[k] ?? 'CLIENT_AND_SERVER_AUTH')
    ) {
      continue;
    }
    if (
      await unchangedBehindSecretReference({
        resourceType,
        key: k,
        desired: properties[k],
        previous: previousProperties[k],
        maskSecrets: context?.maskSecrets,
      })
    ) {
      continue;
    }
    changedImmutable = k;
    break;
  }
  if (changedImmutable) {
    // A drift revert must never replace: consumers would keep pointing at the deleted certificate.
    if (isDriftRevert(context)) {
      throw revertReplacementRefusal(
        resourceType,
        logicalId,
        `its ${changedImmutable} differs from the live certificate's and cannot change in place`
      );
    }
    await context?.beforeReplace?.('create-first');
    this.logger.debug(`${changedImmutable} changed, replacing ACM certificate: ${physicalId}`);
    const createResult = await this.create(
      logicalId,
      resourceType,
      properties,
      context?.maskSecrets ? { maskSecrets: context.maskSecrets } : undefined
    );
    const base = {
      physicalId: createResult.physicalId,
      wasReplaced: true as const,
      ...(createResult.attributes ? { attributes: createResult.attributes } : {}),
    };
    if (context?.retainOldOnReplace === true) return base;
    let orphanReason: string | undefined;
    let oldResourceSurvivor: 'kept' | 'unconfirmed' = 'unconfirmed';
    try {
      await context?.beforeOldDelete?.(createResult);
      const deleteResult = await this.delete(
        logicalId,
        physicalId,
        resourceType,
        previousProperties,
        {
          supersededCopy: true,
          ...(context?.maskSecrets && { maskSecrets: context.maskSecrets }),
        }
      );
      // delete() can return 'skipped' without throwing, leaving the old certificate in place.
      if (deleteResult?.outcome === 'skipped') {
        orphanReason = `old certificate ${physicalId} was not deleted: ${deleteResult.reason}`;
        this.logger.warn(
          `Skipped deleting old ACM certificate ${physicalId} during replacement: ${deleteResult.reason}. ` +
            `The old certificate may be orphaned and require manual cleanup.`
        );
      }
    } catch (error) {
      const inUse = isCertificateInUseError(error);
      oldResourceSurvivor = certificateInUseByName(error)
        ? 'kept'
        : replacedDeleteFailureVerdict(error);
      orphanReason = inUse
        ? `old certificate ${physicalId} is still in use by another resource and was not deleted`
        : `old certificate ${physicalId} could not be deleted: ${safeStringify(error)}`;
      this.logger.warn(
        `Failed to delete old ACM certificate ${physicalId} during replacement: ${safeStringify(error)}. ` +
          (inUse
            ? `This usually means a consumer (e.g. a CloudFront distribution) still references it; ` +
              `it can be deleted once DescribeCertificate.InUseBy is empty. `
            : '') +
          `The old certificate may be orphaned and require manual cleanup.`
      );
    }
    return orphanReason !== undefined
      ? {
          ...base,
          outcome: 'partial',
          reason: orphanReason,
          ...(oldResourceSurvivor === 'kept' && { oldResourceSurvivor }),
        }
      : base;
  }

  try {
    const newCt = properties['CertificateTransparencyLoggingPreference'] as string | undefined;
    const oldCt = previousProperties['CertificateTransparencyLoggingPreference'] as
      | string
      | undefined;
    if (newCt && newCt !== oldCt) {
      const options: CertificateOptions = {
        CertificateTransparencyLoggingPreference:
          newCt as CertificateOptions['CertificateTransparencyLoggingPreference'],
      };
      await this.acmClient.send(
        new UpdateCertificateOptionsCommand({ CertificateArn: physicalId, Options: options })
      );
      this.logger.debug(`Updated certificate Options on ${physicalId}`);
    }

    await this.updateTags(
      physicalId,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags']
    );

    return {
      physicalId,
      wasReplaced: false,
      attributes: {
        Arn: physicalId,
        CertificateArn: physicalId,
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update ACM certificate ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function updateTags(
  this: ACMCertificateProvider,
  certificateArn: string,
  resourceType: string,
  logicalId: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown
): Promise<void> {
  const plan = planTagDiff(oldTagsRaw, newTagsRaw);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(tagWarning);
  }
  const tagsToRemove: Array<{ Key: string; Value?: string }> = plan.remove.map((Key) => ({
    Key,
  }));
  const tagsToAdd = [...plan.set].map(([Key, Value]) => ({ Key, Value }));

  if (tagsToRemove.length > 0) {
    await this.acmClient.send(
      new RemoveTagsFromCertificateCommand({ CertificateArn: certificateArn, Tags: tagsToRemove })
    );
  }
  if (tagsToAdd.length > 0) {
    await this.acmClient.send(
      new AddTagsToCertificateCommand({ CertificateArn: certificateArn, Tags: tagsToAdd })
    );
  }
}
