import { getSettledWriteOnlyPropertyPaths } from '../write-only-properties.js';
import { maskedMemberPaths } from './read-masked-members.js';

const oidcSecretKept = (list: string): readonly (readonly string[])[] => [
  [list, '*', 'AuthenticateOidcConfig', 'UseExistingClientSecret'],
];

/** Request flags the service does not store: Cloud Control reads them back as `false`. */
const CC_SEND_ONLY_MEMBERS: ReadonlyMap<string, readonly (readonly string[])[]> = new Map([
  ['AWS::ElasticLoadBalancingV2::Listener', oidcSecretKept('DefaultActions')],
  ['AWS::ElasticLoadBalancingV2::ListenerRule', oidcSecretKept('Actions')],
]);

/** Members a Cloud Control read shows, but not as the resource holds them. */
export function misreadMemberPaths(resourceType: string): ReadonlyArray<readonly string[]> {
  return [...maskedMemberPaths(resourceType), ...(CC_SEND_ONLY_MEMBERS.get(resourceType) ?? [])];
}

/** Members a Cloud Control revert takes from the template, since no read holds them. */
export function templateHeldMemberPaths(resourceType: string): ReadonlyArray<readonly string[]> {
  return [...getSettledWriteOnlyPropertyPaths(resourceType), ...misreadMemberPaths(resourceType)];
}
