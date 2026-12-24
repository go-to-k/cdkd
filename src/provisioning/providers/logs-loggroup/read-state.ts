import type { LogsLogGroupProvider } from '../logs-loggroup-provider.js';
import {
  DescribeIndexPoliciesCommand,
  DescribeLogGroupsCommand,
  GetDataProtectionPolicyCommand,
  ListTagsForResourceCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-cloudwatch-logs';
import { readResourcePolicy } from './resource-policy.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import {
  type ReadCurrentStateContext,
  type ResourceNotFound,
  RESOURCE_NOT_FOUND,
} from '../../../types/resource.js';
import {
  declaredMemberDocument,
  type MemberRead,
  policyDocumentMatchesDeclared,
  memberReadFailure,
  settleDeclaredMember,
  warnUnsettledMember,
} from '../../settle-after-own-write.js';

export async function getAttribute(
  this: LogsLogGroupProvider,
  physicalId: string,
  _resourceType: string,
  attributeName: string
): Promise<unknown> {
  if (attributeName !== 'Arn') {
    return undefined;
  }
  return this.buildArn(physicalId);
}

function isStandardClassOnly(err: unknown): boolean {
  const e = err as { name?: unknown; message?: unknown } | null;
  return (
    e?.name === 'ValidationException' &&
    typeof e.message === 'string' &&
    e.message.includes('only supported on the Standard log class')
  );
}

function isResourceNotFound(err: unknown): boolean {
  return (
    err instanceof ResourceNotFoundException ||
    (err as { name?: unknown } | null)?.name === 'ResourceNotFoundException'
  );
}

async function readDataProtectionPolicy(
  this: LogsLogGroupProvider,
  physicalId: string
): Promise<MemberRead<unknown>> {
  let document: string | undefined;
  try {
    document = (
      await this.logsClient.send(
        new GetDataProtectionPolicyCommand({ logGroupIdentifier: physicalId })
      )
    ).policyDocument;
  } catch (err) {
    if (isResourceNotFound(err)) return 'refused';
    throw err;
  }
  if (!document) return 'absent';
  try {
    return { value: JSON.parse(document) as unknown };
  } catch {
    return { value: document };
  }
}

export async function readCurrentState(
  this: LogsLogGroupProvider,
  physicalId: string,
  logicalId: string,
  _resourceType: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  try {
    const resp = await this.logsClient.send(
      new DescribeLogGroupsCommand({ logGroupNamePrefix: physicalId })
    );
    const found = resp.logGroups?.find((g) => g.logGroupName === physicalId);
    if (!found) return RESOURCE_NOT_FOUND;

    const result: Record<string, unknown> = {};
    if (found.logGroupName !== undefined) result['LogGroupName'] = found.logGroupName;
    result['KmsKeyId'] = found.kmsKeyId ?? '';
    // 0 means never expire; always emitted so a console-added retention policy shows as drift.
    result['RetentionInDays'] = found.retentionInDays ?? 0;
    if (found.logGroupClass !== undefined) result['LogGroupClass'] = found.logGroupClass;
    result['DeletionProtectionEnabled'] = found.deletionProtectionEnabled ?? false;
    result['BearerTokenAuthenticationEnabled'] = found.bearerTokenAuthenticationEnabled ?? false;

    // ListTagsForResource rejects the trailing ":*" of a log group ARN.
    let tags: Array<{ Key: string; Value: string }> = [];
    if (found.arn) {
      const arnForTags = found.arn.replace(/:\*$/, '');
      try {
        const tagsResp = await this.logsClient.send(
          new ListTagsForResourceCommand({ resourceArn: arnForTags })
        );
        tags = normalizeAwsTagsToCfn(tagsResp.tags);
      } catch (err) {
        if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
        throw err;
      }
    }
    result['Tags'] = tags;

    // A non-STANDARD class can refuse this read or DescribeIndexPolicies with ValidationException;
    // any other failure must throw, not read as "no policy".
    const notStandard = found.logGroupClass !== undefined && found.logGroupClass !== 'STANDARD';
    const standardOnly = (err: unknown): boolean => notStandard && isStandardClassOnly(err);
    let dpp: MemberRead<unknown>;
    let dppError: unknown;
    let dppFailed = false;
    try {
      dpp = await readDataProtectionPolicy.call(this, physicalId);
    } catch (err) {
      if (standardOnly(err)) {
        dpp = 'refused';
      } else {
        dpp = memberReadFailure(err);
        dppError = err;
        dppFailed = true;
      }
    }
    const declared =
      context?.afterOwnWrite === true
        ? declaredMemberDocument(properties?.['DataProtectionPolicy'])
        : undefined;
    if (declared !== undefined) {
      dpp = await settleDeclaredMember(
        dpp,
        async () => {
          try {
            return await readDataProtectionPolicy.call(this, physicalId);
          } catch (err) {
            if (standardOnly(err)) return 'refused';
            throw err;
          }
        },
        (document) => policyDocumentMatchesDeclared(document, declared),
        declared,
        this.ownWriteRereadDelaysMs,
        () =>
          warnUnsettledMember(this.logger, logicalId, 'AWS::Logs::LogGroup', 'DataProtectionPolicy')
      );
    }
    if (dppFailed && (dpp === 'failed' || dpp === 'refused')) throw dppError;
    result['DataProtectionPolicy'] = typeof dpp === 'object' ? dpp.value : '';

    let fieldIndexPolicies: unknown[] = [];
    try {
      const idxResp = await this.logsClient.send(
        new DescribeIndexPoliciesCommand({ logGroupIdentifiers: [physicalId] })
      );
      const logGroupLevel = (idxResp.indexPolicies ?? []).filter((p) => p.source !== 'ACCOUNT');
      fieldIndexPolicies = logGroupLevel
        .map((p): unknown => {
          if (!p.policyDocument) return undefined;
          try {
            return JSON.parse(p.policyDocument) as unknown;
          } catch {
            return p.policyDocument;
          }
        })
        .filter((p): p is unknown => p !== undefined);
    } catch (err) {
      if (!isResourceNotFound(err) && !standardOnly(err)) throw err;
    }
    result['FieldIndexPolicies'] = fieldIndexPolicies;

    if (found.arn) {
      const arn = found.arn.replace(/:\*$/, '');
      Object.assign(
        result,
        await readResourcePolicy(
          this,
          logicalId,
          arn,
          properties?.['ResourcePolicyDocument'],
          context
        )
      );
    }

    return result;
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
}
