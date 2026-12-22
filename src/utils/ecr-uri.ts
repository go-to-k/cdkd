import { derivePartitionAndUrlSuffix } from './aws-partition.js';
import { escapeRegExp } from './regexp.js';

export interface EcrRegistryHostForm {
  labels: string;
  fixedUrlSuffix?: string;
  partitions?: readonly string[];
}

/**
 * FIPS and `on.aws` hosts exist only in `aws`/`aws-us-gov`; `cdkd gc` ignores `partitions` on
 * purpose, since over-matching only keeps assets.
 */
const COMMERCIAL_AND_GOVCLOUD = ['aws', 'aws-us-gov'] as const;
export const ECR_REGISTRY_HOST_FORMS: readonly EcrRegistryHostForm[] = [
  { labels: 'dkr.ecr' },
  { labels: 'dkr.ecr-fips', partitions: COMMERCIAL_AND_GOVCLOUD },
  { labels: 'dkr-ecr', fixedUrlSuffix: 'on.aws', partitions: COMMERCIAL_AND_GOVCLOUD },
  { labels: 'dkr-ecr-fips', fixedUrlSuffix: 'on.aws', partitions: COMMERCIAL_AND_GOVCLOUD },
];

const ECR_HOST_FORMS_LONGEST_FIRST = [...ECR_REGISTRY_HOST_FORMS].sort(
  (a, b) => b.labels.length - a.labels.length
);

const ECR_HOST_FORM_BY_LABELS = new Map(ECR_REGISTRY_HOST_FORMS.map((form) => [form.labels, form]));

/** Add only non-capturing groups: `cdkd gc` reads the ECR tag and digest by group index. */
export function ecrRegistryHostPattern(segments: {
  accountId: string;
  region: string;
  partitionUrlSuffix: string;
}): string {
  const forms = ECR_HOST_FORMS_LONGEST_FIRST.map((form) => {
    const suffix =
      form.fixedUrlSuffix === undefined
        ? segments.partitionUrlSuffix
        : escapeRegExp(form.fixedUrlSuffix);
    return `${escapeRegExp(form.labels)}\\.${segments.region}\\.${suffix}`;
  });
  return `${segments.accountId}\\.(?:${forms.join('|')})`;
}

const ECR_HOST_LABELS_RUN = new RegExp(
  `\\.(?:${ECR_HOST_FORMS_LONGEST_FIRST.map((form) => escapeRegExp(form.labels)).join('|')})\\.`,
  'i'
);

/** Shape test only (tolerates `${AWS::...}` placeholders); it must never gate a `docker login`. */
export function hasEcrRegistryHostLabels(host: string): boolean {
  return ECR_HOST_LABELS_RUN.test(host);
}

const ECR_URI_HOST_REGEX = new RegExp(
  `^(\\d{12})\\.(${ECR_HOST_FORMS_LONGEST_FIRST.map((form) => escapeRegExp(form.labels)).join(
    '|'
  )})\\.([^.]+)\\.([^/]+)/`,
  'i'
);

const CANONICAL_REGION_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

const CANONICAL_URL_SUFFIX = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;

const GENERIC_REGION_SHAPE = /^[a-z]+(?:-[a-z0-9]+)+-\d+$/;

/**
 * Mirrors each partition's `regionRegex` in botocore `partitions.json`; `eusc-` is deliberately
 * widened to any country code.
 */
const AWS_REGION_ID = new RegExp(
  '^(?:' +
    [
      '(?:us|eu|ap|sa|ca|me|af|il|mx)-[a-z0-9]+-\\d+',
      'cn-[a-z0-9]+-\\d+',
      'us-gov-[a-z0-9]+-\\d+',
      'us-iso-[a-z0-9]+-\\d+',
      'us-isob-[a-z0-9]+-\\d+',
      'eu-isoe-[a-z0-9]+-\\d+',
      'us-isof-[a-z0-9]+-\\d+',
      'eusc-[a-z]+-[a-z0-9]+-\\d+',
    ].join('|') +
    ')$'
);

export function isKnownAwsRegionId(region: string): boolean {
  return AWS_REGION_ID.test(region);
}

function matchEcrRegistryHost(
  imageUri: string
):
  | { accountId: string; region: string; suffix: string; expectedSuffix: string | undefined }
  | undefined {
  const m = ECR_URI_HOST_REGEX.exec(imageUri);
  if (!m) return undefined;
  // Test the raw captures before `toLowerCase()`: it folds U+212A to `k`, letting a look-alike
  // pass as a real region or suffix.
  if (!CANONICAL_REGION_SEGMENT.test(m[3]!)) return undefined;
  if (!CANONICAL_URL_SUFFIX.test(m[4]!)) return undefined;
  const form = ECR_HOST_FORM_BY_LABELS.get(m[2]!.toLowerCase());
  if (!form) return undefined;
  const region = m[3]!.toLowerCase();
  if (!AWS_REGION_ID.test(region)) {
    if (!GENERIC_REGION_SHAPE.test(region)) return undefined;
    return { accountId: m[1]!, region, suffix: m[4]!.toLowerCase(), expectedSuffix: undefined };
  }
  const partition = derivePartitionAndUrlSuffix(region);
  return {
    accountId: m[1]!,
    region,
    suffix: m[4]!.toLowerCase(),
    // `undefined` (form not served in this partition) matches no suffix.
    expectedSuffix:
      form.partitions && !form.partitions.includes(partition.partition)
        ? undefined
        : (form.fixedUrlSuffix ?? partition.urlSuffix).toLowerCase(),
  };
}

/** Keep this module free of AWS SDK imports: `ecs-task-resolver.ts` depends on that. */
export function parseEcrRegistryHost(
  imageUri: string
): { accountId: string; region: string } | undefined {
  const m = matchEcrRegistryHost(imageUri);
  if (!m) return undefined;
  // Accepting any suffix would point `docker login` at a registry AWS does not own.
  if (m.expectedSuffix === undefined || m.suffix !== m.expectedSuffix) return undefined;
  return { accountId: m.accountId, region: m.region };
}

export function looksLikeEcrHostWithForeignSuffix(imageUri: string): boolean {
  const m = matchEcrRegistryHost(imageUri);
  return m !== undefined && m.suffix !== m.expectedSuffix;
}
