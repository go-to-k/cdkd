import type {
  ImageScanningConfiguration,
  ImageTagMutability,
  ImageTagMutabilityExclusionFilter,
} from '@aws-sdk/client-ecr';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';

/**
 * A redacted or missing snapshot value sends nothing: replayingState alone never licenses changing
 * a live setting.
 */

const MUTABILITY_VALUES: ReadonlySet<string> = new Set([
  'MUTABLE',
  'IMMUTABLE',
  'MUTABLE_WITH_EXCLUSION',
  'IMMUTABLE_WITH_EXCLUSION',
]);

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
