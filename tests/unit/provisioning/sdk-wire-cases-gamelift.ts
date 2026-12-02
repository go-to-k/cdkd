import {
  ACCOUNT,
  TAGS_REFUSED,
  createOnlyOf,
  setOutputOverrides,
  type Throw,
  type TypeCase,
} from './sdk-wire-harness.js';
import { GameLiftGameServerGroupProvider } from '../../../src/provisioning/providers/gamelift-game-server-group-provider.js';

/**
 * The GameLift game server group wire case (go-to-k/cdkd#7549). Run by
 * `sdk-wire-coverage-gamelift.test.ts`, which mocks the client the provider
 * builds; the ledger in `sdk-wire-coverage.test.ts` counts it as covered.
 * `DescribeGameServerGroup` answers ACTIVE, so the create's wait reads once.
 */

const ARN = `arn:aws:gamelift:us-east-1:${ACCOUNT}:gameservergroup/gsg-1`;

// Not gaps: what update() deliberately sends nothing for.
const ASG_AT_CREATE =
  'applied to the Auto Scaling group at create only; CloudFormation leaves a change too (warned)';
const DELETE_TIME = 'a delete-time input: delete() reads it from the record';
const KEPT_LIVE =
  'a removed enum keeps its live value, as CloudFormation does (A/B on go-to-k/cdkd#7549)';
const REQUIRED = 'schema-required: a template cannot remove it';
const RENAME =
  'a name change is refused as ResourceUpdateNotSupportedError (--replace); an add or remove is not a valid template';

const required = (property: string, says: RegExp): Throw => ({
  why: `${property} is required (schema, or refused by CloudFormation)`,
  says,
});
const DEFINITIONS = required('InstanceDefinitions[].InstanceType', /InstanceType string|non-empty list/);
const TARGET = required('AutoScalingPolicy.TargetTrackingConfiguration.TargetValue', /TargetValue must be a number/);

const ASG_KEYS = [
  'AutoScalingPolicy',
  'AutoScalingPolicy.EstimatedInstanceWarmup',
  'AutoScalingPolicy.TargetTrackingConfiguration',
  'AutoScalingPolicy.TargetTrackingConfiguration.TargetValue',
  'LaunchTemplate',
  'LaunchTemplate.LaunchTemplateId',
  'LaunchTemplate.LaunchTemplateName',
  'LaunchTemplate.Version',
  'MaxSize',
  'MinSize',
  'VpcSubnets',
  'VpcSubnets.0',
];
const LEAVES = new Set([
  'AutoScalingPolicy.EstimatedInstanceWarmup',
  'AutoScalingPolicy.TargetTrackingConfiguration.TargetValue',
  'LaunchTemplate.LaunchTemplateId',
  'LaunchTemplate.LaunchTemplateName',
  'LaunchTemplate.Version',
  'MaxSize',
  'MinSize',
  'VpcSubnets.0',
]);

export const CASES_GAMELIFT: TypeCase[] = [
  {
    resourceType: 'AWS::GameLift::GameServerGroup',
    provider: () => {
      const provider = new GameLiftGameServerGroupProvider();
      provider.groupWait = { pollIntervalMs: 0, timeoutMs: 60_000, sleep: async () => {} };
      return provider;
    },
    physicalId: ARN,
    createOnly: createOnlyOf('AWS::GameLift::GameServerGroup'),
    arm: () =>
      setOutputOverrides({
        CreateGameServerGroupCommand: () => ({ GameServerGroup: { GameServerGroupArn: ARN } }),
        DescribeGameServerGroupCommand: () => ({
          GameServerGroup: { GameServerGroupArn: ARN, Status: 'ACTIVE' },
        }),
      }),
    exempt: {},
    targets: [],
    bags: [
      {
        name: 'every declared property',
        bag: {
          GameServerGroupName: 'gsg-1',
          RoleArn: `arn:aws:iam::${ACCOUNT}:role/gsg`,
          MinSize: 1,
          MaxSize: 2,
          LaunchTemplate: { LaunchTemplateId: 'lt-1', LaunchTemplateName: 'lt-name', Version: '3' },
          InstanceDefinitions: [
            { InstanceType: 'c5.large', WeightedCapacity: '1' },
            { InstanceType: 'm5.large', WeightedCapacity: '2' },
          ],
          AutoScalingPolicy: {
            EstimatedInstanceWarmup: 60,
            TargetTrackingConfiguration: { TargetValue: 50 },
          },
          BalancingStrategy: 'ON_DEMAND_ONLY',
          GameServerProtectionPolicy: 'FULL_PROTECTION',
          VpcSubnets: ['subnet-aaaaaaaaaaaaa'],
          DeleteOption: 'RETAIN',
          Tags: [{ Key: 'k', Value: 'v' }],
        },
        expectedSilent: {
          ...Object.fromEntries(
            ASG_KEYS.flatMap((key) => [
              [`update-add:${key}`, ASG_AT_CREATE],
              [`update-remove:${key}`, ASG_AT_CREATE],
              ...(LEAVES.has(key) ? [[`update-vary:${key}`, ASG_AT_CREATE]] : []),
            ])
          ),
          ...Object.fromEntries(
            ['create', 'create-vary', 'update-add', 'update-remove', 'update-vary'].map((d) => [
              `${d}:DeleteOption`,
              DELETE_TIME,
            ])
          ),
          'update-remove:BalancingStrategy': KEPT_LIVE,
          'update-remove:GameServerProtectionPolicy': KEPT_LIVE,
          'update-remove:RoleArn': REQUIRED,
          'update-remove:InstanceDefinitions': REQUIRED,
          'update-add:GameServerGroupName': RENAME,
          'update-remove:GameServerGroupName': RENAME,
          'update-vary:GameServerGroupName': RENAME,
        },
        expectedRemovalThrows: {
          'create:GameServerGroupName': required('GameServerGroupName', /GameServerGroupName is required/),
          'create:RoleArn': required('RoleArn', /RoleArn is required/),
          'create:LaunchTemplate': required('LaunchTemplate', /LaunchTemplate is required/),
          'create:InstanceDefinitions': DEFINITIONS,
          'create:InstanceDefinitions.0.InstanceType': DEFINITIONS,
          'create:InstanceDefinitions.1.InstanceType': DEFINITIONS,
          'update-remove:InstanceDefinitions.0.InstanceType': DEFINITIONS,
          'update-remove:InstanceDefinitions.1.InstanceType': DEFINITIONS,
          'create:AutoScalingPolicy.TargetTrackingConfiguration': TARGET,
          'create:AutoScalingPolicy.TargetTrackingConfiguration.TargetValue': TARGET,
          ...Object.fromEntries(
            ['create', 'update-add', 'update-remove'].flatMap((d) => [
              [`${d}:Tags.0.Key`, TAGS_REFUSED],
              [`${d}:Tags.0.Value`, TAGS_REFUSED],
            ])
          ),
        },
      },
    ],
  },
];
