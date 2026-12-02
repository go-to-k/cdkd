import type {
  ImageScanningConfiguration,
  ImageTagMutability,
  ImageTagMutabilityExclusionFilter,
} from '@aws-sdk/client-ecr';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';

/**
 * go-to-k/cdkd#7538: what a rollback revert sends for an ECR repository's
 * `ImageScanningConfiguration` or `ImageTagMutability` that the RESTORED
 * record does not declare.
 *
 * A template that removes either sends nothing (CloudFormation keeps the
 * live value, measured: ScanOnPush true and IMMUTABLE stayed), so a record
 * without one says nothing about what AWS held before the failed deploy. The
 * revert therefore reads the restored record's `observedProperties`
 * (`UpdateContext.restoredObservedProperties`, what AWS held after that
 * record's deploy, where `readCurrentState` always emits both):
 *
 * - the snapshot holds a usable value: send it back;
 * - no snapshot, or an unusable / redacted value: send nothing and say so —
 *   `replayingState` alone never licenses changing the live setting.
 */

const MUTABILITY_VALUES: ReadonlySet<string> = new Set([
  'MUTABLE',
  'IMMUTABLE',
  'MUTABLE_WITH_EXCLUSION',
  'IMMUTABLE_WITH_EXCLUSION',
]);

/** @returns the scanning configuration to Put, or `undefined` to send nothing. */
export function restoredScanningConfiguration(
  restoredObservedProperties: Readonly<Record<string, unknown>> | undefined,
  warn: (message: string) => void,
  repositoryName: string
): ImageScanningConfiguration | undefined {
  const observed = restoredObservedProperties?.['ImageScanningConfiguration'];
  const scanOnPush =
    typeof observed === 'object' && observed !== null && !isRedactedRecordedValue(observed)
      ? (observed as Record<string, unknown>)['ScanOnPush']
      : undefined;
  if (typeof scanOnPush === 'boolean') return { scanOnPush };
  warn(
    `ECR repository ${repositoryName}: the restored template declares no ImageScanningConfiguration ` +
      `and cdkd recorded no usable pre-deploy reading of it, so the live scan-on-push setting the ` +
      `failed deploy applied stays. Declare ImageScanningConfiguration to set it.`
  );
  return undefined;
}

/**
 * The observed `ImageTagMutability`, with its exclusion filters when the mode
 * takes them. A `*_WITH_EXCLUSION` mode without a usable filter list is
 * unusable: AWS refuses that mode without filters.
 *
 * @returns the PutImageTagMutability members to send, or `undefined` to send
 *   nothing.
 */
export function restoredTagMutability(
  restoredObservedProperties: Readonly<Record<string, unknown>> | undefined,
  warn: (message: string) => void,
  repositoryName: string
):
  | {
      imageTagMutability: ImageTagMutability;
      imageTagMutabilityExclusionFilters?: ImageTagMutabilityExclusionFilter[];
    }
  | undefined {
  const mutability = restoredObservedProperties?.['ImageTagMutability'];
  if (typeof mutability === 'string' && MUTABILITY_VALUES.has(mutability)) {
    if (!mutability.endsWith('_WITH_EXCLUSION')) {
      return { imageTagMutability: mutability as ImageTagMutability };
    }
    const filters = usableExclusionFilters(
      restoredObservedProperties?.['ImageTagMutabilityExclusionFilters']
    );
    if (filters !== undefined) {
      return {
        imageTagMutability: mutability as ImageTagMutability,
        imageTagMutabilityExclusionFilters: filters,
      };
    }
  }
  warn(
    `ECR repository ${repositoryName}: the restored template declares no ImageTagMutability and ` +
      `cdkd recorded no usable pre-deploy reading of it, so the live tag mutability the failed ` +
      `deploy applied stays. Declare ImageTagMutability to set it.`
  );
  return undefined;
}

/** A non-empty list of `{ WILDCARD, <string> }` filters in CFn shape, mapped to the SDK's. */
function usableExclusionFilters(value: unknown): ImageTagMutabilityExclusionFilter[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || isRedactedRecordedValue(value)) {
    return undefined;
  }
  const out: ImageTagMutabilityExclusionFilter[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) return undefined;
    const e = entry as Record<string, unknown>;
    const filterType = e['ImageTagMutabilityExclusionFilterType'];
    const filter = e['ImageTagMutabilityExclusionFilterValue'];
    if (typeof filterType !== 'string' || typeof filter !== 'string' || filter === '') {
      return undefined;
    }
    out.push({
      filterType: filterType as ImageTagMutabilityExclusionFilter['filterType'],
      filter,
    });
  }
  return out;
}
