import type { Scope } from '@aws-sdk/client-wafv2';

// Kept out of wafv2-provider.ts so the intrinsic resolver does not load the WAFv2 SDK client at
// startup.

export function parseWebACLArn(arn: string): {
  id: string | undefined;
  name: string | undefined;
  scope: Scope;
} {
  const parts = arn.split(':');
  const resourcePart = parts.slice(5).join(':');
  const segments = resourcePart.split('/');
  const scopeRaw = segments[0];
  const name = segments[2];
  const id = segments[3];

  const scope: Scope = scopeRaw === 'global' ? 'CLOUDFRONT' : 'REGIONAL';

  return { id, name, scope };
}
