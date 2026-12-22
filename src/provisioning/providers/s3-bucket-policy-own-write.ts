import { type ResourceNotFound, RESOURCE_NOT_FOUND } from '../../types/resource.js';
import type { ReadCurrentStateContext } from '../../types/resource.js';
import {
  declaredPolicyDocument,
  type MemberRead,
  policyDocumentMatchesDeclared,
  settleDeclaredMember,
  warnUnsettledMember,
} from '../settle-after-own-write.js';

type BucketPolicyRead = Record<string, unknown> | ResourceNotFound | undefined;

const NO_BASELINE: Record<string, unknown> = {};

/**
 * After cdkd's own write, a policy still missing after the re-reads means no baseline, never
 * RESOURCE_NOT_FOUND; every other read takes `first` as is.
 */
export async function settleBucketPolicyRead(
  first: BucketPolicyRead,
  read: () => Promise<BucketPolicyRead>,
  options: {
    logicalId: string;
    properties: Record<string, unknown> | undefined;
    context: ReadCurrentStateContext | undefined;
    delaysMs: readonly number[];
    partition?: string | undefined;
    logger: { warn: (message: string) => void };
  }
): Promise<BucketPolicyRead> {
  const declared =
    options.context?.afterOwnWrite === true
      ? declaredPolicyDocument(options.properties)
      : undefined;
  if (declared === undefined || first === undefined) return first;
  const asMember = (answer: BucketPolicyRead): MemberRead<Record<string, unknown>> =>
    answer === RESOURCE_NOT_FOUND ? 'absent' : answer === undefined ? 'failed' : { value: answer };
  const settled = await settleDeclaredMember(
    asMember(first),
    async () => asMember(await read()),
    (value) => policyDocumentMatchesDeclared(value['PolicyDocument'], declared, options.partition),
    NO_BASELINE,
    options.delaysMs,
    () =>
      warnUnsettledMember(
        options.logger,
        options.logicalId,
        'AWS::S3::BucketPolicy',
        'PolicyDocument'
      )
  );
  if (typeof settled !== 'object') return first;
  return settled.value === NO_BASELINE ? undefined : settled.value;
}
