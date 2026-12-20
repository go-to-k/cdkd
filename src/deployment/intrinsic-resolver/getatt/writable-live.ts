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
 * go-to-k/cdkd#8722: `Fn::GetAtt` of a writable property (or a member of
 * one) the specification does not list as an attribute, on an
 * SDK-provisioned record that holds no value for it in `properties` or
 * `observedProperties`: CloudFormation answers the value AWS holds (measured:
 * undeclared `Tenancy` -> `default`, `MetadataOptions.HttpEndpoint` ->
 * `enabled`). Read live, once per record per run, through the healer's
 * `readProperties` (the provider's `readCurrentState`), and served through the
 * attribute secrecy note. `undefined` (the caller goes on to its refusal)
 * when any condition fails: a Cloud Control record (its model is its
 * attributes), a listed attribute (a per-type arm owns it), a write-only or
 * read-only head, a record holding the path (or a stand-in on it), no read,
 * a path the read lacks, or a stand-in in the read.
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
