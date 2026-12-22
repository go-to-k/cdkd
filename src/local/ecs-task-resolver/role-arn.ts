import type { TemplateResource } from '../../types/resource.js';
import { substituteAgainstState, type SubstitutionContext } from '../state-resolver.js';
import { secretCapableRead } from './container.js';

export const TASK_ROLE_ACCOUNT_PLACEHOLDER = '${AWS::AccountId}';

export const TASK_ROLE_PARTITION_PLACEHOLDER = '${AWS::Partition}';

function placeholderRoleArn(pathAndName: string): string {
  return `arn:${TASK_ROLE_PARTITION_PLACEHOLDER}:iam::${TASK_ROLE_ACCOUNT_PLACEHOLDER}:role${pathAndName}`;
}

export function sameStackRoleLogicalId(
  value: unknown,
  resources: Record<string, TemplateResource>
): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const obj = value as Record<string, unknown>;
  let refLogicalId: string | undefined;
  if ('Ref' in obj && typeof obj['Ref'] === 'string') {
    refLogicalId = obj['Ref'];
  } else if ('Fn::GetAtt' in obj) {
    const arg = obj['Fn::GetAtt'];
    if (Array.isArray(arg) && typeof arg[0] === 'string') {
      const attr = typeof arg[1] === 'string' ? arg[1] : '';
      if (attr === '' || attr === 'Arn') refLogicalId = arg[0];
    }
  }
  if (refLogicalId === undefined) return undefined;
  return resources[refLogicalId]?.Type === 'AWS::IAM::Role' ? refLogicalId : undefined;
}

export type TaskRoleUnresolvedReason = 'no-state' | 'no-record' | 'path-not-literal';

export interface RoleArnResolution {
  arn?: string;
  unresolved?: { logicalId: string; reason: TaskRoleUnresolvedReason };
}

function roleArnFromStateRecord(
  logicalId: string,
  role: TemplateResource,
  subContext: SubstitutionContext | undefined
): { arn: string } | { reason: TaskRoleUnresolvedReason } {
  if (!subContext) return { reason: 'no-state' };
  const record = subContext.resources[logicalId];
  if (!record) return { reason: 'no-record' };
  const arn = record.attributes?.['Arn'];
  if (typeof arn === 'string' && arn.length > 0) return { arn };
  const name = record.physicalId;
  if (typeof name !== 'string' || name.length === 0) return { reason: 'no-record' };
  const rawPath = role.Properties?.['Path'];
  if (rawPath === undefined) return { arn: placeholderRoleArn(`/${name}`) };
  if (typeof rawPath !== 'string' || !/^\/(?:.*\/)?$/.test(rawPath)) {
    return { reason: 'path-not-literal' };
  }
  return { arn: placeholderRoleArn(`${rawPath}${name}`) };
}

export function resolveRoleArn(
  value: unknown,
  resources: Record<string, TemplateResource>,
  subContext?: SubstitutionContext
): RoleArnResolution {
  if (value === undefined || value === null) return {};
  if (typeof value === 'string') return { arn: value };
  if (typeof value !== 'object') return {};
  const obj = value as Record<string, unknown>;

  if ('Ref' in obj || 'Fn::GetAtt' in obj) {
    const logicalId = sameStackRoleLogicalId(value, resources);
    if (logicalId === undefined) return {};
    const fromState = roleArnFromStateRecord(logicalId, resources[logicalId]!, subContext);
    if ('arn' in fromState) return { arn: fromState.arn };
    return {
      arn: placeholderRoleArn(`/${logicalId}`),
      unresolved: { logicalId, reason: fromState.reason },
    };
  }

  if ('Fn::Join' in obj || 'Fn::Sub' in obj) {
    if (!subContext) return {};
    // Never build a role ARN from a possible secret: the AssumeRole refusal quotes a malformed
    // one.
    if (secretCapableRead(value, subContext.resources) !== undefined) return {};
    const sub = substituteAgainstState(value, subContext);
    if (sub.kind === 'literal' && typeof sub.value === 'string' && sub.value.length > 0) {
      return { arn: sub.value };
    }
    return {};
  }

  return {};
}
