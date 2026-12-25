import { describe, expect, it } from 'vite-plus/test';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { unsetKeyRevertSplit } from '../../../src/cli/commands/drift/revert-unset-keys.js';
import { undeclaredUncomparedDriftKeys } from '../../../src/cli/commands/drift/baseline-keys.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#9282: a deployment group's Cloud Control read reports its last
 * CodeDeploy deployment as `Deployment`. A template that does not declare it
 * is not drifted by a deployment, and `--revert` still reverts the rest.
 */
const TYPE = 'AWS::CodeDeploy::DeploymentGroup';
type Bag = Record<string, unknown>;

const declared: Bag = {
  ApplicationName: 'app',
  AutoRollbackConfiguration: { Enabled: true, Events: ['DEPLOYMENT_FAILURE'] },
  DeploymentConfigName: 'CodeDeployDefault.LambdaAllAtOnce',
  DeploymentStyle: { DeploymentOption: 'WITH_TRAFFIC_CONTROL', DeploymentType: 'BLUE_GREEN' },
  ServiceRoleArn: 'arn:aws:iam::123456789012:role/dg',
};
const observedAtCreate: Bag = {
  ...declared,
  AutoScalingGroups: [],
  DeploymentGroupName: 'dg',
  ECSServices: [],
  Ec2TagFilters: [],
  OnPremisesInstanceTagFilters: [],
  OutdatedInstancesStrategy: 'UPDATE',
  Tags: [],
  TerminationHookEnabled: false,
  TriggerConfigurations: [],
};
const lambdaDeployment = {
  Revision: { RevisionType: 'AppSpecContent' },
  IgnoreApplicationStopFailures: false,
};
const cfnDeployment = {
  Description: 'CloudFormation Deployment',
  Revision: { RevisionType: 'String' },
  IgnoreApplicationStopFailures: false,
};

const record = (properties: Bag, observedProperties: Bag): ResourceState =>
  ({
    physicalId: 'app|dg',
    resourceType: TYPE,
    provisionedBy: 'cc-api',
    properties,
    observedProperties,
    ccUnsetKeysAtCapture: Object.keys(observedProperties).includes('Deployment')
      ? ['AlarmConfiguration', 'LoadBalancerInfo']
      : ['AlarmConfiguration', 'Deployment', 'LoadBalancerInfo'],
    attributes: {},
    dependencies: [],
  }) as unknown as ResourceState;

const changesOf = async (resource: ResourceState, aws: Bag) =>
  computeDriftChanges({
    resource,
    logicalId: 'Dg',
    provider: {} as ResourceProvider,
    comparisonBaseline: resource.observedProperties ?? resource.properties,
    aws,
    resolvePrincipalUniqueId: async () => undefined,
    readOnlyPathsLookup: Promise.resolve([]),
  });

describe('an undeclared CodeDeploy deployment group Deployment (go-to-k/cdkd#9282)', () => {
  it('is no drift once a deployment has run', async () => {
    const resource = record(declared, observedAtCreate);
    const aws = { ...observedAtCreate, Deployment: lambdaDeployment };
    expect(await changesOf(resource, aws)).toEqual([]);
  });

  it('is no drift when a later deployment replaces the one the baseline recorded', async () => {
    const resource = record(declared, { ...observedAtCreate, Deployment: lambdaDeployment });
    const aws = { ...observedAtCreate, Deployment: cfnDeployment };
    expect(await changesOf(resource, aws)).toEqual([]);
  });

  it('leaves real drift beside it reported, and revertable', async () => {
    const resource = record(declared, observedAtCreate);
    const aws = {
      ...observedAtCreate,
      AutoRollbackConfiguration: {
        Enabled: true,
        Events: ['DEPLOYMENT_FAILURE', 'DEPLOYMENT_STOP_ON_REQUEST'],
      },
      Deployment: lambdaDeployment,
    };
    const changes = await changesOf(resource, aws);
    expect(changes.map((change) => change.path)).toEqual(['AutoRollbackConfiguration.Events']);
    expect(unsetKeyRevertSplit(TYPE, resource, changes, aws)).toEqual({ reset: [], refused: [] });
  });

  it.each([
    [TYPE, 'Deployment'],
    ['AWS::IoTWireless::WirelessDevice', 'LastUplinkReceivedAt'],
    ['AWS::IoTWireless::WirelessGateway', 'LastUplinkReceivedAt'],
  ])('%s %s is skipped only while undeclared', (type, key) => {
    expect(undeclaredUncomparedDriftKeys(type, {})).toEqual([key]);
    expect(undeclaredUncomparedDriftKeys(type, { [key]: 'x' })).toEqual([]);
  });

  it('is compared where the template declares it', async () => {
    const withDeployment = { ...declared, Deployment: cfnDeployment };
    const resource = record(withDeployment, { ...observedAtCreate, Deployment: cfnDeployment });
    const aws = { ...observedAtCreate, Deployment: lambdaDeployment };
    expect((await changesOf(resource, aws)).map((change) => change.path)).toContain(
      'Deployment.Revision.RevisionType'
    );
  });
});
