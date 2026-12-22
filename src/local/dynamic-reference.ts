import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamicReferenceResolver } from 'cdk-local/internal';
import { awsClientDefaults } from '../utils/aws-client-defaults.js';
import { realAwsException } from './local-aws-wiring.js';
import { canonicalizeRegion } from '../utils/aws-partition.js';

/**
 * Values land in the container, so clients use `ignoreAssumedRole` (caller identity, not
 * `--role-arn`). SDK regions are case-sensitive.
 */
export function createCallerDynamicReferenceResolver(
  profile: string | undefined
): DynamicReferenceResolver {
  return new DynamicReferenceResolver({
    secretsManagerClientFactory: (region, route) => {
      const realAws = realAwsException('SECRETS_MANAGER', route.workload);
      return new SecretsManagerClient({
        ...awsClientDefaults({ profile, ignoreAssumedRole: true, realAws }),
        ...(region && { region: canonicalizeRegion(region) }),
        ...(profile && { profile }),
      });
    },
    ssmClientFactory: (region, route) => {
      const realAws = realAwsException('SSM', route.workload);
      return new SSMClient({
        ...awsClientDefaults({ profile, ignoreAssumedRole: true, realAws }),
        ...(region && { region: canonicalizeRegion(region) }),
        ...(profile && { profile }),
      });
    },
  });
}
