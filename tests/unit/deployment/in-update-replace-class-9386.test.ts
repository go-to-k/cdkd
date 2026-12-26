/**
 * go-to-k/cdkd#9386 class: every provider whose own `update()` replaces the resource create-first
 * hands the copy it created to `beforeOldDelete`, before it sends the old resource's delete, as the
 * id and attributes its result then names. The population is every provider source asking
 * `beforeReplace('create-first')`; a new one fails here until it has a row.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ReplacementCopy,
  ResourceProvider,
  UpdateContext,
} from '../../../src/types/resource.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const root = join(import.meta.dirname, '../../../src/provisioning/providers');
const createFirst = readdirSync(root, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.ts'))
  .filter((file) =>
    readFileSync(join(root, file), 'utf8').includes("beforeReplace?.('create-first')")
  )
  .sort();

interface Row {
  provider: () => Promise<ResourceProvider & Record<string, unknown>>;
  create: string;
  delete: string;
  type: string;
  physicalId: string;
  desired: Record<string, unknown>;
  previous: Record<string, unknown>;
}

const ROWS: Record<string, Row> = {
  [join('iam-role', 'update.ts')]: {
    provider: async () =>
      new (
        await import('../../../src/provisioning/providers/iam-role-provider.js')
      ).IAMRoleProvider() as never,
    create: 'create',
    delete: 'delete',
    type: 'AWS::IAM::Role',
    physicalId: 'role-a',
    desired: {
      RoleName: 'role-b',
      AssumeRolePolicyDocument: { Statement: [] },
    },
    previous: {
      RoleName: 'role-a',
      AssumeRolePolicyDocument: { Statement: [] },
    },
  },
  [join('iam-managed-policy', 'update.ts')]: {
    provider: async () =>
      new (
        await import('../../../src/provisioning/providers/iam-managed-policy-provider.js')
      ).IAMManagedPolicyProvider() as never,
    create: 'create',
    delete: 'delete',
    type: 'AWS::IAM::ManagedPolicy',
    physicalId: 'arn:aws:iam::123456789012:policy/policy-a',
    desired: {
      ManagedPolicyName: 'policy-b',
      PolicyDocument: { Statement: [] },
    },
    previous: {
      ManagedPolicyName: 'policy-a',
      PolicyDocument: { Statement: [] },
    },
  },
  [join('acm-certificate', 'update.ts')]: {
    provider: async () =>
      new (
        await import('../../../src/provisioning/providers/acm-certificate-provider.js')
      ).ACMCertificateProvider() as never,
    create: 'create',
    delete: 'delete',
    type: 'AWS::CertificateManager::Certificate',
    physicalId: 'arn:aws:acm:us-east-1:123456789012:certificate/a',
    desired: { DomainName: 'b.example.com', ValidationMethod: 'DNS' },
    previous: { DomainName: 'a.example.com', ValidationMethod: 'DNS' },
  },
  [join('apigateway', 'resource-deployment.ts')]: {
    provider: async () =>
      new (
        await import('../../../src/provisioning/providers/apigateway-provider.js')
      ).ApiGatewayProvider() as never,
    create: 'createResource',
    delete: 'deleteResource',
    type: 'AWS::ApiGateway::Resource',
    physicalId: 'res-a',
    desired: { RestApiId: 'api', ParentId: 'root', PathPart: 'b' },
    previous: { RestApiId: 'api', ParentId: 'root', PathPart: 'a' },
  },
};

describe('a provider replacing inside update() hands its copy over before the old delete (#9386 class)', () => {
  it('every create-first provider has a row, and every row a provider', () => {
    expect(createFirst.length).toBeGreaterThanOrEqual(4);
    expect(createFirst).toEqual(Object.keys(ROWS).sort());
  });

  it.each(createFirst)('%s', async (file) => {
    const row = ROWS[file]!;
    const provider = await row.provider();
    const order: string[] = [];
    const made = { physicalId: 'copy-id', attributes: { Arn: 'copy-arn' } };
    const methods = provider as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    vi.spyOn(methods, row.create).mockImplementation(async () => {
      order.push('create');
      return made;
    });
    vi.spyOn(methods, row.delete).mockImplementation(async () => {
      order.push('delete');
      return undefined;
    });
    const handed: ReplacementCopy[] = [];
    const context: UpdateContext = {
      beforeReplace: async () => undefined,
      beforeOldDelete: async (copy) => {
        order.push('beforeOldDelete');
        handed.push(copy);
      },
    };
    const result = await provider.update(
      'Res',
      row.physicalId,
      row.type,
      row.desired,
      row.previous,
      context
    );
    expect(order).toEqual(['create', 'beforeOldDelete', 'delete']);
    expect(result.wasReplaced).toBe(true);
    expect(handed).toEqual([{ physicalId: result.physicalId, attributes: result.attributes }]);
    expect(handed[0]!.physicalId).toBe('copy-id');
  });
});
