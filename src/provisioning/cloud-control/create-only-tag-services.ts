import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import type { ServiceTagClient } from './service-tags.js';
import { serviceTagClient } from './service-tags.js';
import type { ServiceTagType } from './service-tag-types.js';

type Model = Record<string, unknown>;

/** The control plane of this global service answers in us-west-2 only. */
const RECOVERY_CONTROL_REGION = 'us-west-2';

const toList = (tags: Record<string, string>) =>
  Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));

interface Refused {
  readonly StatusCode?: number | undefined;
  readonly ErrorCode?: string | undefined;
  readonly ErrorMessage?: string | undefined;
}

/** For services whose own client is too large to ship for two calls. */
export async function openTaggingApi(region: string, arn: string): Promise<ServiceTagClient> {
  const { ResourceGroupsTaggingAPIClient, TagResourcesCommand, UntagResourcesCommand } =
    await import('@aws-sdk/client-resource-groups-tagging-api');
  const client = new ResourceGroupsTaggingAPIClient({ ...ambientClientDefaults(), region });
  let refusedByServer = false;
  // The API answers 200 for a resource it could not tag.
  const settle = (failed: Record<string, Refused> | undefined): void => {
    const refused = Object.values(failed ?? {})[0];
    if (refused === undefined) return;
    refusedByServer ||= !(refused.StatusCode !== undefined && refused.StatusCode < 500);
    throw Object.assign(
      new Error(refused.ErrorMessage ?? 'The Resource Groups Tagging API reported a failure'),
      {
        name: refused.ErrorCode ?? 'TaggingFailed',
        $metadata: { httpStatusCode: refused.StatusCode },
      }
    );
  };
  const ResourceARNList = [arn];
  const calls = serviceTagClient(client, {
    tag: async (Tags) =>
      settle(
        (await client.send(new TagResourcesCommand({ ResourceARNList, Tags }))).FailedResourcesMap
      ),
    untag: async (TagKeys) =>
      settle(
        (await client.send(new UntagResourcesCommand({ ResourceARNList, TagKeys })))
          .FailedResourcesMap
      ),
  });
  return { ...calls, maySet: () => refusedByServer || calls.maySet() };
}

async function openS3Control(region: string, ResourceArn: string): Promise<ServiceTagClient> {
  const { S3ControlClient, TagResourceCommand, UntagResourceCommand } =
    await import('@aws-sdk/client-s3-control');
  const client = new S3ControlClient({ ...ambientClientDefaults(), region });
  const target = { AccountId: ResourceArn.split(':')[4], ResourceArn };
  return serviceTagClient(client, {
    tag: (tags) => client.send(new TagResourceCommand({ ...target, Tags: toList(tags) })),
    // The API removes only the first key of a request, and answers success.
    untag: async (keys) => {
      for (const key of keys) {
        throwIfDeadlineExpired();
        await client.send(new UntagResourceCommand({ ...target, TagKeys: [key] }));
      }
    },
  });
}

async function openOmics(region: string, resourceArn: string): Promise<ServiceTagClient> {
  const { OmicsClient, TagResourceCommand, UntagResourceCommand } =
    await import('@aws-sdk/client-omics');
  const client = new OmicsClient({ ...ambientClientDefaults(), region });
  return serviceTagClient(client, {
    tag: (tags) => client.send(new TagResourceCommand({ resourceArn, tags })),
    untag: (tagKeys) => client.send(new UntagResourceCommand({ resourceArn, tagKeys })),
  });
}

const row = (
  noun: string,
  service: string,
  open: ServiceTagType['open'],
  arn: (model: Model) => unknown
): ServiceTagType => ({
  noun,
  service,
  evidence: '`createOnlyProperties [/properties/Tags] cannot be updated`; CloudFormation tags it',
  open,
  arn,
});

const mediaLive = (noun: string): ServiceTagType =>
  row(noun, 'MediaLive', openTaggingApi, (model) => model['Arn']);

/** One row per `IN_PLACE_TAG_TYPES` entry. */
export const CREATE_ONLY_TAG_ROWS: ReadonlyArray<readonly [string, ServiceTagType]> = [
  ['AWS::MediaLive::CloudWatchAlarmTemplate', mediaLive('alarm template')],
  ['AWS::MediaLive::CloudWatchAlarmTemplateGroup', mediaLive('alarm template group')],
  ['AWS::MediaLive::EventBridgeRuleTemplate', mediaLive('rule template')],
  ['AWS::MediaLive::EventBridgeRuleTemplateGroup', mediaLive('rule template group')],
  ['AWS::MediaLive::SignalMap', mediaLive('signal map')],
  [
    'AWS::Omics::AnnotationStore',
    row('annotation store', 'HealthOmics', openOmics, (model) => model['StoreArn']),
  ],
  [
    'AWS::Omics::VariantStore',
    row('variant store', 'HealthOmics', openOmics, (model) => model['StoreArn']),
  ],
  [
    'AWS::Route53RecoveryControl::ControlPanel',
    row(
      'control panel',
      'Route 53 Recovery Control',
      (_region, arn) => openTaggingApi(RECOVERY_CONTROL_REGION, arn),
      (model) => model['ControlPanelArn']
    ),
  ],
  [
    'AWS::S3::AccessGrant',
    row('access grant', 'S3', openS3Control, (model) => model['AccessGrantArn']),
  ],
  [
    'AWS::S3::AccessGrantsInstance',
    row('access grants instance', 'S3', openS3Control, (model) => model['AccessGrantsInstanceArn']),
  ],
  [
    'AWS::S3::AccessGrantsLocation',
    row('access grants location', 'S3', openS3Control, (model) => model['AccessGrantsLocationArn']),
  ],
  [
    'AWS::SageMaker::Project',
    row('project', 'SageMaker', openTaggingApi, (model) => model['ProjectArn']),
  ],
];
