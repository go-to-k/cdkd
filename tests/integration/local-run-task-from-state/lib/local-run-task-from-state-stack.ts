import * as cdk from 'aws-cdk-lib';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sm from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';

/**
 * `autoDeleteImages` is deliberately unset: verify.sh empties the repo, keeping the fixture free
 * of CDK custom resources.
 */
export class LocalRunTaskFromStateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const repo = new ecr.Repository(this, 'MyRepo', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    // Pin the logical id so the Fn::Sub `${MyRepo}` placeholder matches it.
    (repo.node.defaultChild as ecr.CfnRepository).overrideLogicalId('MyRepo');

    const table = new ddb.Table(this, 'MyTable', {
      partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    (table.node.defaultChild as ddb.CfnTable).overrideLogicalId('MyTable');

    const secret = new sm.Secret(this, 'MySecret', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ user: 'cdkd' }),
        generateStringKey: 'password',
        excludePunctuation: true,
        passwordLength: 16,
      },
    });
    (secret.node.defaultChild as sm.CfnSecret).overrideLogicalId('MySecret');

    const taskDef = new ecs.CfnTaskDefinition(this, 'NginxTaskDef', {
      family: 'cdkd-local-run-task-from-state-fixture',
      requiresCompatibilities: ['EC2'],
      networkMode: 'bridge',
      containerDefinitions: [
        {
          name: 'web',
          image: cdk.Fn.sub(
            '${AWS::AccountId}.dkr.ecr.${AWS::Region}.amazonaws.com/${MyRepo}:latest'
          ),
          essential: true,
          memory: 256,
          portMappings: [
            {
              containerPort: 80,
              hostPort: 18082,
              protocol: 'tcp',
            },
          ],
        },
      ],
    });
    taskDef.overrideLogicalId('NginxTaskDef');

    // L2 `fromEcrRepository` is deliberate: it synthesizes Fn::Join, a second resolver path.
    const taskDefL2 = new ecs.TaskDefinition(this, 'NginxTaskDefL2', {
      compatibility: ecs.Compatibility.EC2,
      networkMode: ecs.NetworkMode.BRIDGE,
    });
    taskDefL2.addContainer('web', {
      image: ecs.ContainerImage.fromEcrRepository(repo, 'latest'),
      essential: true,
      memoryLimitMiB: 256,
      portMappings: [{ containerPort: 80, hostPort: 18083, protocol: ecs.Protocol.TCP }],
    });
    (taskDefL2.node.defaultChild as ecs.CfnTaskDefinition).overrideLogicalId('NginxTaskDefL2');

    // Synthesized only with `-c cdkd8418Undeployed=true`, which verify.sh passes to `local
    // run-task`, never to `deploy`.
    if (this.node.tryGetContext('cdkd8418Undeployed') === 'true') {
      const undeployedRepo = new ecr.Repository(this, 'UndeployedRepo', {
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      const undeployedTaskDef = new ecs.TaskDefinition(this, 'UndeployedRepoTaskDef', {
        compatibility: ecs.Compatibility.EC2,
        networkMode: ecs.NetworkMode.BRIDGE,
      });
      undeployedTaskDef.addContainer('web', {
        image: ecs.ContainerImage.fromEcrRepository(undeployedRepo, 'latest'),
        essential: true,
        memoryLimitMiB: 256,
        portMappings: [{ containerPort: 80, hostPort: 18086, protocol: ecs.Protocol.TCP }],
      });
      (undeployedTaskDef.node.defaultChild as ecs.CfnTaskDefinition).overrideLogicalId(
        'UndeployedRepoTaskDef'
      );
    }

    const nonPlainHostTaskDef = (id: string, host: string, hostPort: number) => {
      const td = new ecs.CfnTaskDefinition(this, id, {
        family: `cdkd-local-run-task-from-state-${id.toLowerCase()}`,
        requiresCompatibilities: ['EC2'],
        networkMode: 'bridge',
        containerDefinitions: [
          {
            name: 'web',
            image: cdk.Fn.sub(`${host}/\${MyRepo}:latest`),
            essential: true,
            memory: 256,
            portMappings: [{ containerPort: 80, hostPort, protocol: 'tcp' }],
          },
        ],
      });
      td.overrideLogicalId(id);
    };
    nonPlainHostTaskDef(
      'NginxTaskDefDualStack',
      '${AWS::AccountId}.dkr-ecr.${AWS::Region}.on.aws',
      18084
    );
    nonPlainHostTaskDef(
      'NginxTaskDefFips',
      '${AWS::AccountId}.dkr.ecr-fips.${AWS::Region}.amazonaws.com',
      18085
    );

    // AWS requires `executionRoleArn` on a task definition that has `secrets`.
    const envExecRole = new iam.Role(this, 'EnvTaskDefExecRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'service-role/AmazonECSTaskExecutionRolePolicy'
        ),
      ],
    });
    secret.grantRead(envExecRole);
    (envExecRole.node.defaultChild as iam.CfnRole).overrideLogicalId('EnvTaskDefExecRole');

    const envTaskDef = new ecs.CfnTaskDefinition(this, 'EnvTaskDef', {
      family: 'cdkd-local-run-task-from-state-env-fixture',
      requiresCompatibilities: ['EC2'],
      networkMode: 'bridge',
      executionRoleArn: envExecRole.roleArn,
      containerDefinitions: [
        {
          name: 'printer',
          image: 'public.ecr.aws/docker/library/busybox:1.36',
          essential: true,
          memory: 64,
          command: [
            'sh',
            '-c',
            // Print only DB_SECRET's length so logs do not leak the secret.
            // eslint-disable-next-line no-template-curly-in-string
            'echo "TABLE_NAME=$TABLE_NAME"; echo "TABLE_ARN=$TABLE_ARN"; echo "ENDPOINT=$ENDPOINT"; echo "JOINED=$JOINED"; echo "DB_SECRET_LEN=${#DB_SECRET}"; echo "CMD_ARG=$1"',
            // `cdkd-argv0` fills $0, so the next element is $1.
            'cdkd-argv0',
            table.tableName,
          ],
          environment: [
            { name: 'TABLE_NAME', value: table.tableName },
            { name: 'TABLE_ARN', value: table.tableArn },
            { name: 'ENDPOINT', value: cdk.Fn.sub('local-${AWS::Region}-${MyTable}') },
            { name: 'JOINED', value: cdk.Fn.join('|', [table.tableName, 'literal']) },
          ],
          secrets: [{ name: 'DB_SECRET', valueFrom: secret.secretArn }],
        },
      ],
    });
    envTaskDef.overrideLogicalId('EnvTaskDef');

    // Deliberately non-JSON fixture value, not a credential; verify.sh asserts it never appears in
    // the failure output.
    const plainSecret = new sm.Secret(this, 'PlainSecret', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      secretStringValue: cdk.SecretValue.unsafePlainText(
        'cdkd2189plaintextnotjson-abcdefghijklmnop'
      ),
    });
    (plainSecret.node.defaultChild as sm.CfnSecret).overrideLogicalId('PlainSecret');

    const jsonKeyExecRole = new iam.Role(this, 'JsonKeyTaskDefExecRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'service-role/AmazonECSTaskExecutionRolePolicy'
        ),
      ],
    });
    plainSecret.grantRead(jsonKeyExecRole);
    (jsonKeyExecRole.node.defaultChild as iam.CfnRole).overrideLogicalId('JsonKeyTaskDefExecRole');

    const jsonKeyTaskDef = new ecs.CfnTaskDefinition(this, 'JsonKeyTaskDef', {
      family: 'cdkd-local-run-task-from-state-jsonkey-fixture',
      requiresCompatibilities: ['EC2'],
      networkMode: 'bridge',
      executionRoleArn: jsonKeyExecRole.roleArn,
      containerDefinitions: [
        {
          name: 'jsonkey',
          image: 'public.ecr.aws/docker/library/busybox:1.36',
          essential: true,
          memory: 64,
          // Resolution should fail before this runs. With `--env-vars` it prints the DB_PASS
          // override, which is fixture data; otherwise the marker exposes a regression.
          command: [
            'sh',
            '-c',
            'echo "UNEXPECTED_RESOLUTION_SUCCEEDED"; echo "DB_PASS_VALUE=$DB_PASS"',
          ],
          secrets: [
            { name: 'DB_PASS', valueFrom: `${plainSecret.secretArn}:password::` },
          ],
        },
      ],
    });
    jsonKeyTaskDef.overrideLogicalId('JsonKeyTaskDef');

    const roleTaskRole = new iam.Role(this, 'RoleTaskDefTaskRole', {
      assumedBy: new iam.CompositePrincipal(
        new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
        new iam.AccountRootPrincipal()
      ),
    });
    (roleTaskRole.node.defaultChild as iam.CfnRole).overrideLogicalId('RoleTaskDefTaskRole');

    const roleTaskDef = new ecs.CfnTaskDefinition(this, 'RoleTaskDef', {
      family: 'cdkd-local-run-task-from-state-role-fixture',
      requiresCompatibilities: ['EC2'],
      networkMode: 'bridge',
      taskRoleArn: roleTaskRole.roleArn,
      containerDefinitions: [
        {
          name: 'identity',
          image: 'public.ecr.aws/aws-cli/aws-cli:2.31.0',
          essential: true,
          memory: 256,
          entryPoint: ['/bin/sh', '-c'],
          command: [
            // `$VAR` without braces: cfn-lint reads `${...}` as a Fn::Sub parameter.
            'echo "RELATIVE_URI=$AWS_CONTAINER_CREDENTIALS_RELATIVE_URI"; echo "CALLER=$(aws sts get-caller-identity --region us-east-1 --query Arn --output text 2>&1 | tr "\\n" " ")"',
          ],
        },
      ],
    });
    roleTaskDef.overrideLogicalId('RoleTaskDef');
  }
}
