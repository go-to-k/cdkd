import { getActiveWorkloadAwsWiring, recordAssumedRole } from 'cdk-local/internal';
import {
  getAssumedRoleCredentials,
  getPreAssumeEnvCredentials,
} from '../utils/aws-client-defaults.js';
import { applyRoleArnIfSet } from '../utils/role-arn.js';
import { runWithRealAws } from '../utils/aws-client-defaults.js';

export async function applyRoleArnForLocal(
  opts: Parameters<typeof applyRoleArnIfSet>[0]
): Promise<void> {
  // cdk-local records the role once and would not learn a renewed session.
  const once = { ...opts, refresh: false };
  const wiring = getActiveWorkloadAwsWiring();
  if (wiring?.mixed) await runWithRealAws(() => applyRoleArnIfSet(once));
  else await applyRoleArnIfSet(once);
  const role = getAssumedRoleCredentials();
  if (role === undefined) return;
  recordAssumedRole(getPreAssumeEnvCredentials(), {
    accessKeyId: role.accessKeyId,
    secretAccessKey: role.secretAccessKey,
    sessionToken: role.sessionToken,
  });
}
