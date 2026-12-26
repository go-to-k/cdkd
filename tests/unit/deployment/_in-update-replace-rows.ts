/**
 * Every provider source whose own `update()` replaces the resource create-first only (it asks
 * `beforeReplace('create-first')` and never `'delete-first'`), with what drives that path. A new
 * one fails the class tests until it has a row. `deleteFirst` is every source that can ask
 * `'delete-first'`; its rows are `_in-update-delete-first-rows.ts`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ResourceProvider } from '../../../src/types/resource.js';

const root = join(import.meta.dirname, '../../../src/provisioning/providers');
const sources = readdirSync(root, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.ts'))
  .map((file) => [file, readFileSync(join(root, file), 'utf8')] as const);
export const deleteFirst = sources
  .filter(([, text]) => /beforeReplace\s*(\?\.)?\s*\([^)]*'delete-first'/.test(text))
  .map(([file]) => file)
  .sort();
export const createFirst = sources
  .filter(([file]) => !deleteFirst.includes(file))
  .filter(([, text]) => /beforeReplace\s*(\?\.)?\s*\(\s*'create-first'/.test(text))
  .map(([file]) => file)
  .sort();

export interface Row {
  provider: () => Promise<ResourceProvider & Record<string, unknown>>;
  create: string;
  delete: string;
  type: string;
  physicalId: string;
  desired: Record<string, unknown>;
  previous: Record<string, unknown>;
}

export const ROWS: Record<string, Row> = {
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
