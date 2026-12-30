import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { safeMsg } from '../../utils/display-safe.js';
import { isRedactedRecordedValue } from '../redacted-delete-address.js';
import { openTaggingApi } from './create-only-tag-services.js';
import type { RemovalInput } from './list-entry-removals.js';

type Bag = Readonly<Record<string, unknown>>;

const bags = (value: unknown): Bag[] =>
  Array.isArray(value)
    ? value.filter((v): v is Bag => v !== null && typeof v === 'object' && !Array.isArray(v))
    : [];

/** The recorded keys the template no longer names. A redacted key names nothing to remove. */
function droppedKeys(recorded: Bag[], desired: unknown, where: string, warn: Warn): string[] {
  const kept = new Set(bags(desired).map((tag) => String(tag['Key'])));
  const keys = new Set(recorded.map((tag) => tag['Key']));
  if ([...keys].some(isRedactedRecordedValue)) {
    warn(
      safeMsg`a recorded tag key of ${where} came from a secret, so cdkd cannot tell whether the template still names it. ` +
        'If you took it out, remove the tag in AWS.'
    );
  }
  return [...keys]
    .filter((key) => !isRedactedRecordedValue(key) && key !== undefined)
    .map(String)
    .filter((key) => !kept.has(key));
}
type Warn = (message: string) => void;

export const BOT_ALIAS_TAGS = 'TestBotAliasTags';

export async function untagTestBotAlias(input: RemovalInput): Promise<void> {
  const { region, physicalId, warn } = input;
  const keys = droppedKeys(
    bags(input.previous[BOT_ALIAS_TAGS]),
    input.desired[BOT_ALIAS_TAGS],
    BOT_ALIAS_TAGS,
    warn
  );
  if (keys.length === 0) return;
  const botArn = (await input.readModel())['Arn'];
  const suffix = `:bot/${physicalId}`;
  if (typeof botArn !== 'string' || !botArn.endsWith(suffix)) {
    throw input.failure('Cloud Control did not return the ARN of the bot. Retry the deploy.');
  }
  const alias = `${botArn.slice(0, -suffix.length)}:bot-alias/${physicalId}/TSTALIASID`;
  const client = await openTaggingApi(region, alias);
  try {
    throwIfDeadlineExpired();
    await client.untag(keys);
  } finally {
    client.destroy();
  }
}

export const CANARY_REPLICAS = 'Replicas';

export async function untagCanaryReplicas(input: RemovalInput): Promise<void> {
  const recorded = bags(input.previous[CANARY_REPLICAS]);
  if (
    recorded.some(
      (r) =>
        typeof r['Tags'] === 'string' ||
        (bags(r['Tags']).length > 0 && isRedactedRecordedValue(r['Location']))
    )
  ) {
    input.warn(
      'the recorded Region or tags of a canary replica came from a secret, so cdkd cannot tell which tags the template dropped. ' +
        'If you took one out, remove it from the replica in AWS.'
    );
  }
  for (const replica of bags(input.desired[CANARY_REPLICAS])) {
    const region = replica['Location'];
    if (typeof region !== 'string') continue;
    // AWS's own read never holds the tags: absent there means unread.
    if (input.fromReadback && replica['Tags'] === undefined) continue;
    const keys = droppedKeys(
      recorded.filter((r) => r['Location'] === region).flatMap((r) => bags(r['Tags'])),
      replica['Tags'],
      `the canary replica in ${region}`,
      input.warn
    );
    if (keys.length === 0) continue;
    const replicated = replica['ResourcesToReplicateTags'];
    const alsoFunction = Array.isArray(replicated) && replicated.includes('lambda-function');
    await untagCanary(input, region, keys, alsoFunction);
  }
}

async function untagCanary(
  { physicalId: Name, failure }: RemovalInput,
  region: string,
  TagKeys: string[],
  alsoFunction: boolean
): Promise<void> {
  const { SyntheticsClient, GetCanaryCommand, UntagResourceCommand } =
    await import('@aws-sdk/client-synthetics');
  const client = new SyntheticsClient({ ...ambientClientDefaults(), region });
  try {
    const { Canary } = await client.send(new GetCanaryCommand({ Name }));
    // A canary that runs several browsers has a function for each; the read adds a version.
    const functions = new Set(
      [Canary?.EngineArn, ...(Canary?.EngineConfigs ?? []).map((engine) => engine.EngineArn)]
        .filter((arn): arn is string => arn !== undefined && arn !== '')
        .map((arn) => arn.split(':').slice(0, 7).join(':'))
    );
    const [first] = functions;
    if (first === undefined) {
      throw failure(
        safeMsg`Synthetics did not return the function of the canary replica in ${region}. Retry the deploy.`
      );
    }
    const [, partition, , , account] = first.split(':');
    throwIfDeadlineExpired();
    await client.send(
      new UntagResourceCommand({
        ResourceArn: `arn:${partition}:synthetics:${region}:${account}:canary:${Name}`,
        TagKeys,
      })
    );
    if (alsoFunction) await untagFunctions([...functions], region, TagKeys);
  } finally {
    client.destroy();
  }
}

async function untagFunctions(arns: string[], region: string, TagKeys: string[]): Promise<void> {
  const { LambdaClient, UntagResourceCommand } = await import('@aws-sdk/client-lambda');
  const client = new LambdaClient({ ...ambientClientDefaults(), region });
  try {
    for (const Resource of arns) {
      throwIfDeadlineExpired();
      await client.send(new UntagResourceCommand({ Resource, TagKeys }));
    }
  } finally {
    client.destroy();
  }
}
