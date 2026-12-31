import { expect, it, vi } from 'vite-plus/test';
import {
  GetBucketLocationCommand,
  NoSuchBucket,
  PutBucketLifecycleConfigurationCommand,
} from '@aws-sdk/client-s3';
import { CLOSED_OBJECT_MEMBERS } from '../../../src/provisioning/closed-object-members.generated.js';
import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';
import { lifecycleUsesFilterForm } from '../../../src/provisioning/providers/s3-bucket/lifecycle-fold.js';

const send = vi.fn(async (command: unknown) => {
  if (command instanceof GetBucketLocationCommand) {
    throw new NoSuchBucket({ message: 'absent', $metadata: { httpStatusCode: 404 } });
  }
  return {};
});
vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3')>()),
  ...(await import('./s3-create-client-forward.js')).forwardedS3Client(),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ s3: { send, config: { region: async () => 'us-east-1' } } }),
}));

const type = 'AWS::S3::Bucket';
const bucket = { BucketName: 'versioned-uploads' };
const transition = { StorageClass: 'GLACIER', TransitionInDays: 45 };
const actions = {
  NoncurrentVersionExpiration: { NoncurrentDays: 30 },
  NoncurrentVersionTransition: transition,
  NoncurrentVersionTransitions: transition,
};

it('exercises every lifecycle action that accepts a version count', () => {
  const schema = JSON.parse(CLOSED_OBJECT_MEMBERS.get(type)!) as Record<string, string[]>;
  const paths = Object.keys(schema).filter((path) => path.startsWith('LifecycleConfiguration.Rules.') &&
    schema[path]!.includes('NewerNoncurrentVersions'));
  expect(paths.sort()).toEqual(Object.keys(actions).map((key) => 'LifecycleConfiguration.Rules.' + key).sort());
});

it.each(['GLACIER', 'STANDARD_IA'])('counts only transitions sent alongside a plural %s entry', (storageClass) => {
  const rule = {
    Prefix: 'uploads/',
    NoncurrentVersionTransition: { ...transition, NewerNoncurrentVersions: 3 },
    NoncurrentVersionTransitions: [{ StorageClass: storageClass, TransitionInDays: 30 }],
  };
  expect(lifecycleUsesFilterForm([rule])).toBe(storageClass !== transition.StorageClass);
});

function scopes(config: unknown) {
  const { Rules } = config as { Rules: { Prefix?: string; Filter?: unknown }[] };
  return Rules.map(({ Prefix, Filter }) => ({ Prefix, Filter }));
}

for (const [key, action] of Object.entries(actions)) {
  for (const count of [undefined, 3]) {
    const value = count === undefined ? action : { ...action, NewerNoncurrentVersions: count };
    const rule = {
      Id: 'uploads', Prefix: 'uploads/', Status: 'Enabled',
      [key]: key === 'NoncurrentVersionTransitions' ? [{ StorageClass: 'STANDARD_IA', TransitionInDays: 30 }, value] : value,
    };
    const sibling = { Id: 'temp', Prefix: 'temp/', Status: 'Enabled', ExpirationInDays: 7 };
    for (const op of ['create', 'update'] as const) {
      it(`${op} ${key} with count ${count} uses one scope format across the request and record`, async () => {
        send.mockClear();
        const provider = new S3BucketProvider();
        const props = { ...bucket, LifecycleConfiguration: { Rules: [sibling, rule] } };
        const result = op === 'create'
          ? await provider.create('Store', type, props)
          : await provider.update('Store', bucket.BucketName, type, props, {
              ...bucket, LifecycleConfiguration: { Rules: [sibling, rule,
                { Id: 'other', Status: 'Enabled', TagFilters: [{ Key: 'temp', Value: 'yes' }], ExpirationInDays: 1 },
              ] },
            });
        const puts = send.mock.calls.map(([cmd]) => cmd)
          .filter((cmd) => cmd instanceof PutBucketLifecycleConfigurationCommand);
        expect(puts).toHaveLength(1);
        const wire = puts[0]!.input.LifecycleConfiguration!;
        const recorded = result.effectiveProperties ?? props;
        const desired = provider.canonicalizeDesiredProperties(type, props);
        const expected = ['temp/', 'uploads/'].map((Prefix) =>
          count === undefined ? { Prefix } : { Filter: { Prefix } });
        expect(scopes(wire)).toEqual(expected);
        expect(scopes(recorded['LifecycleConfiguration'])).toEqual(expected);
        expect(scopes(desired['LifecycleConfiguration'])).toEqual(expected);
        const sent = wire.Rules![1]!;
        const sentAction = sent.NoncurrentVersionExpiration ?? sent.NoncurrentVersionTransitions?.at(-1);
        expect(sentAction).toBeDefined();
        expect(sentAction?.NewerNoncurrentVersions).toBe(count);
      });
    }
  }
}
