import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

/**
 * go-to-k/cdkd#9552: a resource migrated from CloudFormation holds `aws:` tags, and an update that
 * sends the declared tags as the whole set is refused. The population is every update command
 * `src/provisioning` imports whose input takes tags, read from the SDK's own types: a new one fails
 * here until someone checks it on a migrated resource and gives it a verdict.
 */
const RESENDS = 'goes through sendWithSystemTags';
const REVIEWED: Readonly<Record<string, string>> = {
  'cognito-identity-provider UpdateUserPool': RESENDS,
  'codebuild UpdateProject': RESENDS,
  'application-auto-scaling RegisterScalableTarget': 'sent without tags',
  'cloudwatch PutDashboard': 'sent without tags',
  'cloudwatch PutMetricAlarm': 'measured: tags are ignored on an existing alarm',
  'cloudwatch-logs PutDeliveryDestination': 'sent by the create alone',
  'cloudwatch-logs PutDeliverySource': 'sent by the create alone',
  'ecs RegisterTaskDefinition': 'creates a revision',
  'eventbridge PutRule': 'measured: tags are ignored on an existing rule',
  'frauddetector PutDetector': 'sent with tags by the create alone',
  'frauddetector PutEntityType': 'sent with tags by the create alone',
  'frauddetector PutEventType': 'sent with tags by the create alone',
  'frauddetector PutLabel': 'sent with tags by the create alone',
  'frauddetector PutOutcome': 'sent with tags by the create alone',
  'frauddetector UpdateRuleVersion': 'tags the new rule version',
  'kinesis RegisterStreamConsumer': 'a create',
  'lightsail PutAlarm': 'CloudFormation has no tag on it',
  'route-53 ChangeTagsForResource': 'adds and removes single tags',
  's3 PutBucketTagging': 'measured: CloudFormation takes its tags off the bucket when the import retires the stack',
  'service-catalog UpdateProvisionedProduct': 'measured: CloudFormation puts no aws: tag of its own on it',
  'ssm PutParameter': 'sent with tags by the create alone',
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith('.ts') ? [readFileSync(path, 'utf8')] : [];
  });
}

function commandsTakingTags(): string[] {
  const imported = new Set<string>();
  for (const text of sources('src/provisioning')) {
    for (const [, names, client] of text.matchAll(
      /\{([^{}]*)\}\s*(?:from|=\s*await\s+import\()\s*'@aws-sdk\/client-([a-z0-9-]+)'/g
    )) {
      for (const [, name] of names!.matchAll(/\b((?:Update|Put|Modify|Set|Register|Change|Replace)\w+)Command\b/g)) {
        imported.add(`${client} ${name}`);
      }
    }
  }
  const models = new Map<string, string>();
  return [...imported].filter((command) => {
    const [client, name] = command.split(' ') as [string, string];
    const types = `node_modules/@aws-sdk/client-${client}/dist-types`;
    if (!models.has(client)) {
      const files = readdirSync(`${types}/models`).filter((file) => file.endsWith('.d.ts'));
      models.set(client, files.map((f) => readFileSync(`${types}/models/${f}`, 'utf8')).join('\n'));
    }
    const declared = readFileSync(`${types}/commands/${name}Command.d.ts`, 'utf8');
    const input = new RegExp(`interface ${name}CommandInput extends (\\w+)`).exec(declared)?.[1];
    const body = new RegExp(`export interface ${input}\\b[^{]*\\{([\\s\\S]*?)\\n\\}`).exec(
      models.get(client)!
    )?.[1];
    return body !== undefined && /^ {4}(tags|\w*Tags|TagSet|Tagging)\??: (Tag|Record)/im.test(body);
  });
}

describe('update commands that take the whole tag set', () => {
  it('each has a verdict for a resource that holds aws: tags', () => {
    expect(commandsTakingTags().sort()).toEqual(Object.keys(REVIEWED).sort());
  });
});
