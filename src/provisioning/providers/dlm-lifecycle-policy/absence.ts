/**
 * go-to-k/cdkd#7977: `DLMLifecyclePolicyProvider.readResourceAbsence`, here
 * for the provider file's size cap.
 */
import { GetLifecyclePolicyCommand, type DLMClient } from '@aws-sdk/client-dlm';
import { errorNamed, readAbsenceInRegion } from '../../resource-absence.js';

/** Whether no policy has the DLM-minted id `physicalId` (`GetLifecyclePolicy` ResourceNotFoundException). */
export async function readLifecyclePolicyAbsence(
  client: DLMClient,
  physicalId: string,
  resourceType: string,
  expectedRegion: string
): Promise<boolean | undefined> {
  if (resourceType !== 'AWS::DLM::LifecyclePolicy') return undefined;
  if (!/^policy-[\da-f]+$/.test(physicalId)) return undefined;
  return readAbsenceInRegion(
    client,
    expectedRegion,
    async () => {
      const { Policy } = await client.send(new GetLifecyclePolicyCommand({ PolicyId: physicalId }));
      return Policy?.PolicyId === physicalId ? false : undefined;
    },
    (error) => errorNamed(error, 'ResourceNotFoundException')
  );
}
