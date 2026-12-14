import { describe, it, expect } from 'vite-plus/test';
import { ChangeAllowance } from '../../../src/analyzer/allow-change.js';
import { requireDeploymentApproval } from '../../../src/deployment/deployment-approval.js';
import { diffSecurity, securityDiffTemplates } from '../../../src/analyzer/security-diff.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../src/types/state.js';

const BUCKET_ARN = 'arn:aws:s3:::my-bucket';

const policyDoc = (...statements: Array<Record<string, unknown>>) => ({
  Version: '2012-10-17',
  Statement: statements,
});
const allow = (action: string, resource: unknown = BUCKET_ARN) => ({
  Effect: 'Allow',
  Action: action,
  Resource: resource,
});

const policyProps = (doc: unknown) => ({
  PolicyName: 'P',
  Roles: ['my-role'],
  PolicyDocument: doc,
});

const record = (resourceType: string, properties: Record<string, unknown>): ResourceState =>
  ({ physicalId: 'p', resourceType, properties }) as ResourceState;

const verdict = async (changes: ResourceChange[], records: Record<string, ResourceState> = {}) =>
  (await diffSecurity({ stackName: 'S', changes, records })).broadening;

const statementColumns = ['', 'Resource', 'Effect', 'Action', 'Principal', 'Condition', 'Defined in'];
const bucketPolicyProperties = {
  Bucket: 'my-bucket',
  PolicyDocument: policyDoc({
    ...allow('s3:GetObject'),
    Principal: { Service: 'cloudfront.amazonaws.com' },
  }),
};
const bucketPolicyCells = [BUCKET_ARN, 'Allow', 's3:GetObject', 'Service:cloudfront.amazonaws.com', ''];

function securityTableRows(rendered: string): string[][] {
  return rendered
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split('\n')
    .filter((line) => line.startsWith('│'))
    .map((line) => line.split('│').slice(1, -1).map((cell) => cell.trim()));
}

describe('diffSecurity (go-to-k/cdkd#4601)', () => {
  it('an IAM policy gaining a statement broadens', async () => {
    const before = policyProps(policyDoc(allow('s3:GetObject')));
    const change: ResourceChange = {
      logicalId: 'Pol',
      changeType: 'UPDATE',
      resourceType: 'AWS::IAM::Policy',
      currentProperties: before,
      propertyChanges: [
        {
          path: 'PolicyDocument',
          oldValue: before.PolicyDocument,
          newValue: policyDoc(allow('s3:GetObject'), allow('s3:PutObject')),
          requiresReplacement: false,
        },
      ],
    };
    const result = await diffSecurity({
      stackName: 'S',
      changes: [change],
      records: { Pol: record('AWS::IAM::Policy', before) },
    });
    expect(result.broadening).toBe(true);
    expect(result.rendered).toContain('s3:PutObject');
    expect(result.rendered.replace(/\u001b\[[0-9;]*m/g, '')).toMatch(/s3:PutObject.*│ Pol +│/);
  });

  it('shows each defining resource with its stack but keeps references stack-relative', async () => {
    const ingress = { GroupId: 'sg-1', CidrIp: '10.0.0.0/16', IpProtocol: '-1' };
    const result = await diffSecurity({
      stackName: 'S',
      changes: [
        {
          logicalId: 'Role',
          changeType: 'CREATE',
          resourceType: 'AWS::IAM::Role',
          desiredProperties: { ManagedPolicyArns: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] },
        },
        {
          logicalId: 'Pol',
          changeType: 'CREATE',
          resourceType: 'AWS::IAM::Policy',
          desiredProperties: { ...policyProps(policyDoc(allow('s3:GetObject'))), Roles: [{ Ref: 'Role' }] },
        },
        {
          logicalId: 'Sg',
          changeType: 'CREATE',
          resourceType: 'AWS::EC2::SecurityGroup',
          desiredProperties: { SecurityGroupEgress: [{ CidrIp: '10.1.0.0/16', IpProtocol: '-1' }] },
        },
        { logicalId: 'OldRule', changeType: 'DELETE', resourceType: 'AWS::EC2::SecurityGroupIngress' },
      ],
      records: {
        OldRule: { ...record('AWS::EC2::SecurityGroupIngress', ingress), constructPath: '/S/OldRule/Default' },
      },
      template: {
        Resources: {
          Role: { Type: 'AWS::IAM::Role', Metadata: { 'aws:cdk:path': '/S/Fn/Role/Resource' } },
          Pol: { Type: 'AWS::IAM::Policy', Metadata: { 'aws:cdk:path': 'S/Fn/Role/DefaultPolicy/Resource' } },
          Sg: { Type: 'AWS::EC2::SecurityGroup', Metadata: { 'aws:cdk:path': 'S/Network/Resource' } },
        },
      },
    });
    const table = result.rendered.replace(/\u001b\[[0-9;]*m/g, '');
    expect(table.match(/Defined in/g)).toHaveLength(3);
    expect(table).toMatch(/s3:GetObject.*AWS:\$\{Fn\/Role\}.*│ S\/Fn\/Role\/DefaultPolicy +│/);
    expect(table).toMatch(/\$\{Fn\/Role\}.*ReadOnlyAccess.*│ S\/Fn\/Role +│/);
    expect(table).toMatch(/10\.1\.0\.0\/16.*│ S\/Network +│/);
    expect(table).toMatch(/10\.0\.0\.0\/16.*│ S\/OldRule +│/);
  });

  it.each([
    {
      resourceType: 'AWS::IAM::Policy',
      properties: policyProps(policyDoc(allow('s3:GetObject'))),
      columns: statementColumns,
      cells: [BUCKET_ARN, 'Allow', 's3:GetObject', 'AWS:my-role', ''],
    },
    {
      resourceType: 'AWS::S3::BucketPolicy',
      properties: bucketPolicyProperties,
      columns: statementColumns,
      cells: bucketPolicyCells,
    },
    {
      resourceType: 'AWS::Lambda::Permission',
      properties: { FunctionName: 'my-function', Action: 'lambda:InvokeFunction', Principal: 's3.amazonaws.com' },
      columns: statementColumns,
      cells: ['my-function', 'Allow', 'lambda:InvokeFunction', 'Service:s3.amazonaws.com', ''],
    },
    {
      resourceType: 'AWS::EC2::SecurityGroupIngress',
      properties: { GroupId: 'sg-1', IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp: '10.0.0.0/16' },
      columns: ['', 'Group', 'Dir', 'Protocol', 'Peer', 'Defined in'],
      cells: ['sg-1', 'In', 'TCP 22', '10.0.0.0/16'],
    },
  ])(
    'shows the defining path when $resourceType is added or removed',
    async ({ resourceType, properties, columns, cells }) => {
      const added = await diffSecurity({
        stackName: 'S',
        changes: [{ logicalId: 'Thing', changeType: 'CREATE', resourceType, desiredProperties: properties }],
        records: {},
        template: {
          Resources: {
            Thing: { Type: resourceType, Metadata: { 'aws:cdk:path': '/S/New/Thing/Resource' } },
          },
        },
      });
      const removed = await diffSecurity({
        stackName: 'S',
        changes: [{ logicalId: 'Thing', changeType: 'DELETE', resourceType }],
        records: { Thing: { ...record(resourceType, properties), constructPath: 'S/Old/Thing/Default' } },
        template: { Resources: {} },
      });
      expect(securityTableRows(added.rendered)).toEqual([columns, ['+', ...cells, 'S/New/Thing']]);
      expect(securityTableRows(removed.rendered)).toEqual([columns, ['-', ...cells, 'S/Old/Thing']]);
    }
  );

  it('shows each defining path when two bucket policies add the same statement', async () => {
    const resourceType = 'AWS::S3::BucketPolicy';
    const result = await diffSecurity({
      stackName: 'S',
      changes: ['First', 'Second'].map((logicalId): ResourceChange => ({
        logicalId,
        changeType: 'CREATE',
        resourceType,
        desiredProperties: bucketPolicyProperties,
      })),
      records: {},
      template: {
        Resources: {
          First: { Type: resourceType, Metadata: { 'aws:cdk:path': 'S/First/Resource' } },
          Second: { Type: resourceType, Metadata: { 'aws:cdk:path': 'S/Second/Resource' } },
        },
      },
    });
    const [columns, ...rows] = securityTableRows(result.rendered);
    expect(columns).toEqual(statementColumns);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        ['+', ...bucketPolicyCells, 'S/First'],
        ['+', ...bucketPolicyCells, 'S/Second'],
      ])
    );
  });

  it.each([
    [{ 'aws:cdk:path': 'S/SomeRole/Resource' }, 'S/SomeRole'],
    [undefined, 'SomeRole'],
  ])('shows the source of a role trust statement added by diff with metadata %j', async (Metadata, source) => {
    const resourceType = 'AWS::IAM::Role';
    const result = await diffSecurity({
      stackName: 'S',
      changes: [{
        logicalId: 'SomeRole',
        changeType: 'CREATE',
        resourceType,
        desiredProperties: {
          AssumeRolePolicyDocument: policyDoc({
            Effect: 'Allow',
            Action: 'sts:AssumeRole',
            Principal: { Service: 'ec2.amazonaws.com' },
          }),
        },
      }],
      records: {},
      template: { Resources: { SomeRole: { Type: resourceType, Metadata } } },
    });
    expect(securityTableRows(result.rendered)).toEqual([
      statementColumns,
      ['+', '${SomeRole.Arn}', 'Allow', 'sts:AssumeRole', 'Service:ec2.amazonaws.com', '', source],
    ]);
  });

  it('does not classify moving the same statement to a different policy as a permission change', async () => {
    const props = policyProps(policyDoc(allow('s3:GetObject')));
    const result = await diffSecurity({
      stackName: 'S',
      changes: [
        { logicalId: 'Old', changeType: 'DELETE', resourceType: 'AWS::IAM::Policy' },
        { logicalId: 'New', changeType: 'CREATE', resourceType: 'AWS::IAM::Policy', desiredProperties: props },
      ],
      records: { Old: record('AWS::IAM::Policy', props) },
    });
    expect(result).toEqual({ broadening: false, rendered: '' });
  });

  it('keeps literal reference syntax in the defining path and confines it to one line', async () => {
    const result = await diffSecurity({
      stackName: 'S',
      changes: [{
        logicalId: 'Pol',
        changeType: 'CREATE',
        resourceType: 'AWS::IAM::Policy',
        desiredProperties: policyProps(policyDoc(allow('s3:GetObject'))),
      }],
      records: {},
      template: {
        Resources: {
          Role: { Type: 'AWS::IAM::Role', Metadata: { 'aws:cdk:path': 'S/MyRole/Resource' } },
          Pol: { Type: 'AWS::IAM::Policy', Metadata: { 'aws:cdk:path': 'S/${Role}\nPolicy/Resource' } },
        },
      },
    });
    expect(result.rendered).toContain('S/${Role} Policy');
  });

  it('an IAM policy losing a statement does not broaden', async () => {
    const before = policyProps(policyDoc(allow('s3:GetObject'), allow('s3:PutObject')));
    const change: ResourceChange = {
      logicalId: 'Pol',
      changeType: 'UPDATE',
      resourceType: 'AWS::IAM::Policy',
      currentProperties: before,
      propertyChanges: [
        {
          path: 'PolicyDocument',
          oldValue: before.PolicyDocument,
          newValue: policyDoc(allow('s3:GetObject')),
          requiresReplacement: false,
        },
      ],
    };
    expect(await verdict([change], { Pol: record('AWS::IAM::Policy', before) })).toBe(false);
  });

  it('a new security-group ingress rule broadens; a non-security change does not', async () => {
    const sgBefore = { GroupDescription: 'sg', SecurityGroupIngress: [] };
    const sgChange: ResourceChange = {
      logicalId: 'Sg',
      changeType: 'UPDATE',
      resourceType: 'AWS::EC2::SecurityGroup',
      currentProperties: sgBefore,
      propertyChanges: [
        {
          path: 'SecurityGroupIngress',
          oldValue: [],
          newValue: [{ CidrIp: '0.0.0.0/0', IpProtocol: 'tcp', FromPort: 22, ToPort: 22 }],
          requiresReplacement: false,
        },
      ],
    };
    expect(await verdict([sgChange])).toBe(true);

    const queue: ResourceChange = {
      logicalId: 'Q',
      changeType: 'UPDATE',
      resourceType: 'AWS::SQS::Queue',
      currentProperties: { VisibilityTimeout: 30 },
      propertyChanges: [
        { path: 'VisibilityTimeout', oldValue: 30, newValue: 60, requiresReplacement: false },
      ],
    };
    expect(await verdict([queue])).toBe(false);
  });

  it('a created role with an inline policy broadens; a deleted one does not', async () => {
    const roleProps = {
      AssumeRolePolicyDocument: policyDoc({
        Effect: 'Allow',
        Principal: { Service: 'lambda.amazonaws.com' },
        Action: 'sts:AssumeRole',
      }),
    };
    expect(
      await verdict([
        {
          logicalId: 'Role',
          changeType: 'CREATE',
          resourceType: 'AWS::IAM::Role',
          desiredProperties: roleProps,
        },
      ])
    ).toBe(true);
    expect(
      await verdict(
        [
          {
            logicalId: 'Role',
            changeType: 'DELETE',
            resourceType: 'AWS::IAM::Role',
            currentProperties: roleProps,
          },
        ],
        { Role: record('AWS::IAM::Role', roleProps) }
      )
    ).toBe(false);
  });

  it('a new AWS::Lambda::Permission broadens', async () => {
    expect(
      await verdict([
        {
          logicalId: 'Perm',
          changeType: 'CREATE',
          resourceType: 'AWS::Lambda::Permission',
          desiredProperties: {
            Action: 'lambda:InvokeFunction',
            FunctionName: 'fn',
            Principal: 's3.amazonaws.com',
          },
        },
      ])
    ).toBe(true);
  });

  it('a propagated reference change alone does not broaden (the template did not change)', async () => {
    const before = policyProps(policyDoc(allow('s3:GetObject')));
    const change: ResourceChange = {
      logicalId: 'Pol',
      changeType: 'UPDATE',
      resourceType: 'AWS::IAM::Policy',
      currentProperties: before,
      propertyChanges: [
        {
          path: 'PolicyDocument',
          oldValue: before.PolicyDocument,
          newValue: policyDoc(allow('s3:GetObject', { 'Fn::GetAtt': ['Bucket', 'Arn'] })),
          requiresReplacement: false,
          replacementPropagated: true,
        },
      ],
    };
    expect(await verdict([change], { Pol: record('AWS::IAM::Policy', before) })).toBe(false);
    // ...while the same change as a real template edit does.
    const real = { ...change, propertyChanges: [{ ...change.propertyChanges![0]!, replacementPropagated: undefined }] };
    expect(await verdict([real], { Pol: record('AWS::IAM::Policy', before) })).toBe(true);
  });

  describe('secretMask (the deploy prompt prints resolved values)', () => {
    const NEEDLE = 'ext-id-s3cr3t-4601';
    const mask = (text: string) => text.split(NEEDLE).join('***');
    // A NoEcho parameter's value inside a policy string (an ExternalId condition).
    const trustBefore = policyDoc();
    const trustUpdate: ResourceChange = {
      logicalId: 'Trust',
      changeType: 'UPDATE',
      resourceType: 'AWS::IAM::Policy',
      currentProperties: policyProps(trustBefore),
      propertyChanges: [
        {
          path: 'PolicyDocument',
          oldValue: trustBefore,
          newValue: policyDoc({
            ...allow('s3:GetObject'),
            Condition: { StringEquals: { 'sts:ExternalId': `prefix-${NEEDLE}` } },
          }),
          requiresReplacement: false,
        },
      ],
    };
    const sgCreate: ResourceChange = {
      logicalId: 'Sg',
      changeType: 'CREATE',
      resourceType: 'AWS::EC2::SecurityGroup',
      desiredProperties: {
        GroupDescription: 'sg',
        SecurityGroupIngress: [{ CidrIp: '10.1.2.0/24', IpProtocol: 'tcp', FromPort: 443, ToPort: 443 }],
      },
    };

    it('masks a value holding a secret, decides on it, and still prints the rest', async () => {
      const result = await diffSecurity({
        stackName: 'S',
        changes: [trustUpdate, sgCreate],
        records: {},
        secretMask: () => mask,
      });
      expect(result.broadening).toBe(true);
      expect(result.rendered).not.toContain('s3cr3t');
      expect(result.rendered).toContain('10.1.2.0/24');
      expect(result.rendered).toContain('(Values that hold a secret are shown as ***.)');
      // The statement around the secret is still shown.
      expect(result.rendered).toContain('sts:ExternalId');
      // The secret-bearing change alone still asks.
      const alone = await diffSecurity({
        stackName: 'S',
        changes: [trustUpdate],
        records: {},
        secretMask: () => mask,
      });
      expect(alone.broadening).toBe(true);
      expect(alone.rendered).not.toContain('s3cr3t');
    });

    it('prints a value the mask does not hide', async () => {
      const result = await diffSecurity({
        stackName: 'S',
        changes: [sgCreate],
        records: {},
        secretMask: () => mask,
      });
      expect(result.rendered).toContain('10.1.2.0/24');
      expect(result.rendered).not.toContain('shown as ***');
    });

    it('masks a whole object whose secret keys would collide, never dropping one', async () => {
      const keyMask = (text: string) => text.replace(/key-[ab]-s3cr3t/g, '***');
      const result = await diffSecurity({
        stackName: 'S',
        changes: [
          {
            logicalId: 'Pol',
            changeType: 'CREATE',
            resourceType: 'AWS::IAM::Policy',
            desiredProperties: policyProps(
              policyDoc({
                ...allow('s3:GetObject'),
                Condition: { StringEquals: { 'key-a-s3cr3t': 'x', 'key-b-s3cr3t': 'y' } },
              })
            ),
          },
        ],
        records: {},
        secretMask: () => keyMask,
      });
      expect(result.broadening).toBe(true);
      expect(result.rendered).not.toContain('s3cr3t');
      expect(result.rendered).toContain('s3:GetObject');
    });

    it('masks a Number NoEcho value used as a port', async () => {
      const portMask = (text: string) => text.split('8443').join('***');
      const result = await diffSecurity({
        stackName: 'S',
        changes: [
          {
            ...sgCreate,
            desiredProperties: {
              GroupDescription: 'sg',
              SecurityGroupIngress: [{ CidrIp: '10.1.2.0/24', IpProtocol: 'tcp', FromPort: 8443, ToPort: 8443 }],
            },
          },
        ],
        records: {},
        secretMask: () => portMask,
      });
      expect(result.broadening).toBe(true);
      expect(result.rendered).not.toContain('8443');
      expect(result.rendered).toContain('10.1.2.0/24');
    });

    it('masks a secret in an unchanged property the table shows as context', async () => {
      const before = { PolicyName: 'P', Roles: [`app-${NEEDLE}`], PolicyDocument: policyDoc(allow('s3:GetObject')) };
      const result = await diffSecurity({
        stackName: 'S',
        changes: [
          {
            logicalId: 'Pol',
            changeType: 'UPDATE',
            resourceType: 'AWS::IAM::Policy',
            currentProperties: before,
            propertyChanges: [
              {
                path: 'PolicyDocument',
                oldValue: before.PolicyDocument,
                newValue: policyDoc(allow('s3:GetObject'), allow('s3:PutObject')),
                requiresReplacement: false,
              },
            ],
          },
        ],
        records: {},
        secretMask: () => mask,
      });
      expect(result.broadening).toBe(true);
      expect(result.rendered).toContain('s3:PutObject');
      expect(result.rendered).not.toContain(NEEDLE);
    });

    it.each([
      [
        'cannot be built',
        () => {
          throw new Error('no masker');
        },
      ],
      [
        'throws',
        () => () => {
          throw new Error('mask failed');
        },
      ],
    ])('fails closed when the mask %s: no table, the verdict stands', async (_, secretMask) => {
      const result = await diffSecurity({
        stackName: 'S',
        changes: [trustUpdate, sgCreate],
        records: {},
        secretMask,
      });
      expect(result.broadening).toBe(true);
      expect(result.rendered).toBe(
        'The security changes are not shown: they could not be checked for secrets.\n'
      );
    });
  });

  describe('a masked value whose expression changed (go-to-k/cdkd#4543)', () => {
    const maskedUpdate = (resourceType: string, path: string, other: PropertyChange[] = []): ResourceChange => ({
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType,
      currentProperties: { [path]: '***' },
      propertyChanges: [
        { path, oldValue: '***', newValue: '***', requiresReplacement: false, maskedExpressionChanged: true },
        ...other,
      ],
    });

    it.each([
      ['AWS::IAM::Policy', 'PolicyDocument'],
      ['AWS::IAM::Role', 'AssumeRolePolicyDocument'],
      ['AWS::EC2::SecurityGroup', 'SecurityGroupIngress'],
      ['AWS::Lambda::Permission', 'Principal'],
      ['AWS::S3::BucketPolicy', 'PolicyDocument'],
    ])('in a security property of %s (%s) cannot be judged, so it asks', async (type, path) => {
      const result = await diffSecurity({ stackName: 'S', changes: [maskedUpdate(type, path)], records: {} });
      expect(result.broadening).toBe(true);
      expect(result.rendered).toContain(
        'These changed values are masked, so whether they broaden permissions could not be evaluated:'
      );
      expect(result.rendered).toContain(`  X (${type}): ${path}`);
    });

    it('in a property the security diff does not read does not ask', async () => {
      const result = await diffSecurity({
        stackName: 'S',
        changes: [maskedUpdate('AWS::SSM::Parameter', 'Value'), maskedUpdate('AWS::IAM::Role', 'Description')],
        records: {},
      });
      expect(result.broadening).toBe(false);
      expect(result.rendered).toBe('');
    });

    it('an unchanged masked policy beside another change does not ask', async () => {
      const result = await diffSecurity({
        stackName: 'S',
        changes: [
          {
            logicalId: 'X',
            changeType: 'UPDATE',
            resourceType: 'AWS::IAM::Role',
            currentProperties: { AssumeRolePolicyDocument: '***', Description: 'a' },
            propertyChanges: [{ path: 'Description', oldValue: 'a', newValue: 'b', requiresReplacement: false }],
          },
        ],
        records: {},
      });
      expect(result.broadening).toBe(false);
    });
  });

  it('an empty change list does not broaden', async () => {
    expect(await diffSecurity({ stackName: 'S', changes: [], records: {} })).toEqual({
      broadening: false,
      rendered: '',
    });
  });
});

describe('securityDiffTemplates', () => {
  it('builds an UPDATE from the record plus the diff values, untouched keys equal on both sides', () => {
    const current = { PolicyName: 'P', Roles: ['r'], PolicyDocument: { a: 1 } };
    const { oldTemplate, newTemplate } = securityDiffTemplates(
      [
        {
          logicalId: 'Pol',
          changeType: 'UPDATE',
          resourceType: 'AWS::IAM::Policy',
          currentProperties: current,
          desiredProperties: { PolicyDocument: { 'Fn::Join': ['', []] } },
          propertyChanges: [
            { path: 'PolicyDocument', oldValue: { a: 1 }, newValue: { b: 2 }, requiresReplacement: false },
            { path: 'Roles', oldValue: ['r'], newValue: undefined, requiresReplacement: false },
          ],
        },
        { logicalId: 'Same', changeType: 'NO_CHANGE', resourceType: 'AWS::IAM::Policy' },
      ],
      {}
    );
    expect(oldTemplate.Resources).toEqual({
      Pol: { Type: 'AWS::IAM::Policy', Properties: current },
    });
    expect(newTemplate.Resources).toEqual({
      Pol: { Type: 'AWS::IAM::Policy', Properties: { PolicyName: 'P', PolicyDocument: { b: 2 } } },
    });
  });

  it('a type change puts the recorded type on the old side and the template on the new', () => {
    const { oldTemplate, newTemplate } = securityDiffTemplates(
      [
        {
          logicalId: 'X',
          changeType: 'UPDATE',
          resourceType: 'AWS::IAM::ManagedPolicy',
          currentProperties: { a: 1 },
          desiredProperties: { b: 2 },
          propertyChanges: [
            { path: 'Type', oldValue: 'AWS::IAM::Policy', newValue: 'AWS::IAM::ManagedPolicy', requiresReplacement: true },
          ],
        },
      ],
      {}
    );
    expect(oldTemplate.Resources.X).toEqual({ Type: 'AWS::IAM::Policy', Properties: { a: 1 } });
    expect(newTemplate.Resources.X).toEqual({ Type: 'AWS::IAM::ManagedPolicy', Properties: { b: 2 } });
  });
});

describe('a statement resolved against a resource this deploy changes (go-to-k/cdkd#7804)', () => {
  const OLD_PROVIDER = 'arn:aws:iam::123456789012:oidc-provider/example.com/oidc';
  const trust = (federated: unknown, issuer: string) => ({
    Version: '2012-10-17',
    Statement: [
      {
        Action: 'sts:AssumeRoleWithWebIdentity',
        Effect: 'Allow',
        Principal: { Federated: federated },
        Condition: { StringLike: { [`${issuer}:sub`]: 'repo:o/*' } },
      },
    ],
  });
  const providerReplaced: ResourceChange = {
    logicalId: 'Gh',
    changeType: 'UPDATE',
    resourceType: 'AWS::IAM::OIDCProvider',
    propertyChanges: [
      { path: 'Url', oldValue: 'https://a', newValue: 'https://b', requiresReplacement: true },
    ],
  };

  it('prints the replaced provider as its intrinsic, never its current ARN, on both sides', async () => {
    const before = { AssumeRolePolicyDocument: trust(OLD_PROVIDER, 'example.com/oidc') };
    const role: ResourceChange = {
      logicalId: 'Role',
      changeType: 'UPDATE',
      resourceType: 'AWS::IAM::Role',
      currentProperties: before,
      propertyChanges: [
        {
          path: 'AssumeRolePolicyDocument',
          oldValue: before.AssumeRolePolicyDocument,
          // Resolved against the provider before its replacement: stale.
          newValue: trust(OLD_PROVIDER, 'example.com/oidc2'),
          newValueKnownAfterDeploy: true,
          newValueTemplate: trust({ Ref: 'Gh' }, 'example.com/oidc2'),
          requiresReplacement: false,
        },
      ],
    };
    const result = await diffSecurity({
      stackName: 'S',
      changes: [providerReplaced, role],
      records: { Role: record('AWS::IAM::Role', before) },
    });
    expect(result.broadening).toBe(true);
    expect(result.rendered).not.toContain(OLD_PROVIDER);
    expect(result.rendered).toContain('Federated:${Gh}');
    expect(result.rendered).toContain('example.com/oidc2:sub');

    // Approving the provider does not make its current ARN valid for the role.
    let shown: string | undefined;
    await requireDeploymentApproval({
      options: {
        requireApproval: 'broadening',
        allowChange: new ChangeAllowance([providerReplaced.resourceType]),
        approveDeployment: async (request) => {
          shown = request.securityChanges;
          return true;
        },
      },
      stackName: 'S',
      changes: [providerReplaced, role],
      records: { Role: record('AWS::IAM::Role', before) },
      template: { Resources: {} },
    });
    expect(shown).toContain('Federated:${Gh}');
    expect(shown).not.toContain(OLD_PROVIDER);
  });

  it('keeps a mapping-resolved action resolved beside the pending queue ARN', async () => {
    const OLD_QUEUE = 'arn:aws:sqs:us-east-1:123456789012:map-a';
    const doc = (action: unknown, resource: unknown) => ({
      Version: '2012-10-17',
      Statement: [
        { Effect: 'Allow', Principal: { AWS: 'arn:aws:iam::123456789012:root' }, Action: action, Resource: resource },
      ],
    });
    const before = { Queues: ['https://q/map-a'], PolicyDocument: doc('sqs:SendMessage', OLD_QUEUE) };
    const queueReplaced: ResourceChange = {
      logicalId: 'Q',
      changeType: 'UPDATE',
      resourceType: 'AWS::SQS::Queue',
      propertyChanges: [
        { path: 'QueueName', oldValue: 'map-a', newValue: 'map-b', requiresReplacement: true },
      ],
    };
    const policy: ResourceChange = {
      logicalId: 'QP',
      changeType: 'UPDATE',
      resourceType: 'AWS::SQS::QueuePolicy',
      currentProperties: before,
      propertyChanges: [
        {
          path: 'PolicyDocument',
          oldValue: before.PolicyDocument,
          newValue: doc('sqs:*', OLD_QUEUE),
          newValueKnownAfterDeploy: true,
          newValueTemplate: doc({ 'Fn::FindInMap': ['Cfg', 'dev', 'action'] }, { 'Fn::GetAtt': ['Q', 'Arn'] }),
          requiresReplacement: false,
        },
      ],
    };
    const result = await diffSecurity({
      stackName: 'S',
      changes: [queueReplaced, policy],
      records: { QP: record('AWS::SQS::QueuePolicy', before) },
    });
    expect(result.broadening).toBe(true);
    expect(result.rendered).not.toContain(OLD_QUEUE);
    expect(result.rendered).toContain('${Q.Arn}');
    expect(result.rendered).toContain('sqs:*');
    expect(result.rendered).toContain('sqs:SendMessage');
  });
});
