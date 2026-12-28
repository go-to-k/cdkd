import { describeAwsFailure } from '../utils/aws-failure-text.js';

const SYSTEM_TAG_REFUSAL = /not allowed to mutate system tags/i;

/**
 * Some update calls take the tags as the resource's whole set and refuse one without the `aws:`
 * tags it holds, which a resource migrated from CloudFormation does. Resend with the live ones.
 */
export async function sendWithSystemTags(
  send: (systemTags: readonly (readonly [key: string, value: string])[]) => Promise<void>,
  readLiveTags: () => Promise<Iterable<readonly [key: string, value: string]>>
): Promise<void> {
  try {
    await send([]);
  } catch (error) {
    if (!(error instanceof Error) || !SYSTEM_TAG_REFUSAL.test(error.message)) throw error;
    let live: Iterable<readonly [key: string, value: string]>;
    try {
      live = await readLiveTags();
    } catch (readError) {
      const reason = describeAwsFailure(readError).detail;
      error.message += ` cdkd could not read its live tags to send the aws: ones along: ${reason}`;
      throw error;
    }
    const system = [...live].filter(([key]) => key.startsWith('aws:'));
    if (system.length === 0) throw error;
    await send(system);
  }
}
