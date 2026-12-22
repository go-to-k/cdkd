import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import type { ResourceState } from '../../../types/state.js';
import type { ResolverContext } from '../support.js';
import { getPropertyCoverage } from '../../../provisioning/property-coverage.js';
import {
  holdsStandIn,
  isUnlistedWritableAttribute,
  ownPath,
  recordedWritableValue,
} from '../../getatt-schema-attributes.js';
import { noteAttributeSecrecy } from './secrecy.js';

/**
 * CloudFormation answers GetAtt of an unlisted writable property with the value AWS holds, even if
 * undeclared, so read it live.
 */
export async function liveWritableAttribute(
  resolver: IntrinsicFunctionResolver,
  resource: ResourceState,
  logicalId: string,
  attributeName: string,
  context: ResolverContext
): Promise<{ value: unknown } | undefined> {
  if (resource.provisionedBy === 'cc-api') return undefined;
  const coverage = getPropertyCoverage(resource.resourceType);
  if (coverage === undefined) return undefined;
  const head = attributeName.split('.')[0]!;
  if (!isUnlistedWritableAttribute(resource.resourceType, head, coverage.readOnly))
    return undefined;
  if (
    recordedWritableValue(resource.resourceType, attributeName, coverage.readOnly, resource) !==
    'absent'
  ) {
    return undefined;
  }
  const read = await context.attributeHealer?.readProperties?.(logicalId, resource);
  const found = ownPath(read, attributeName.split('.'));
  if (found === undefined || holdsStandIn(found.value)) return undefined;
  return { value: noteAttributeSecrecy(resolver, logicalId, attributeName, found.value, context) };
}
