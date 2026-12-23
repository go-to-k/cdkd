/** Updates an environment through Assurance, once Cloud Control refused the model it reads back. */
import { isDeepStrictEqual } from 'node:util';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { showsMeasuredRemovedShape } from '../cc-read-only-removal-proof.js';
import type { ServiceField, ServiceUpdate } from './service-api-update.js';

type Model = Record<string, unknown>;

export const ENVIRONMENT_TYPE = 'AWS::Assurance::Environment';

/**
 * CloudFormation's own calls, read from CloudTrail on us-east-1. A successful update of
 * IdentityStore, of OrganizationalUnitIds and to `ORGANIZATION`, their removals included, was not
 * measured: the account has no organization and no Identity Center.
 */
export const ENVIRONMENT_FIELDS: ReadonlyMap<string, ServiceField> = new Map<string, ServiceField>([
  ['Description', { input: 'description' }],
  ['EnvironmentScope', { input: 'environmentScope', cleared: 'SINGLE_ACCOUNT' }],
  ['IdentityStore', { input: 'identityStore', cleared: { disabled: true }, shape: identityStore }],
  ['KmsKeyArn', { input: 'kmsKeyArn', cleared: '' }],
  ['OperatorRole', { input: 'operatorRole' }],
  [
    'OrganizationalUnitIds',
    {
      input: 'organizationalUnitIds',
      cleared: { cleared: true },
      shape: (organizationalUnitIds) => ({ organizationalUnitIds }),
    },
  ],
  ['Regions', { input: 'regions' }],
]);

/** A value read back from AWS also has the two read-only members. */
const IDENTITY_STORE_READ_ONLY: ReadonlySet<string> = new Set(['ApplicationArn', 'Region']);

function identityStore(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { InstanceArn, IdentityCenterRole, ...rest } = value as Model;
  if (Object.keys(rest).some((name) => !IDENTITY_STORE_READ_ONLY.has(name))) return undefined;
  return { config: { instanceArn: InstanceArn, identityCenterRole: IdentityCenterRole } };
}

function holdsNothing(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  return typeof value === 'object' && Object.keys(value).length === 0;
}

/** Exact, as every value is an identifier or free text; the lists have no order. */
function sameValue(sent: unknown, live: unknown): boolean {
  if (Array.isArray(sent) && Array.isArray(live)) {
    return isDeepStrictEqual([...sent].sort(), [...live].sort());
  }
  if (typeof sent === 'object' && sent !== null && typeof live === 'object' && live !== null) {
    return Object.entries(sent)
      .filter(([name]) => !IDENTITY_STORE_READ_ONLY.has(name))
      .every(([name, value]) => (live as Model)[name] === value);
  }
  return sent === live;
}

/** Assurance returns text exactly as sent, so a value in another case is not the sent one. */
export function environmentShows(name: string, desired: unknown, live: unknown): boolean {
  if (holdsNothing(live)) return holdsNothing(desired);
  if (desired === undefined || desired === null) {
    return showsMeasuredRemovedShape(ENVIRONMENT_TYPE, name, live);
  }
  return sameValue(desired, live);
}

export const ENVIRONMENT_UPDATE: ServiceUpdate = {
  resourceType: ENVIRONMENT_TYPE,
  noun: 'environment',
  service: 'Assurance',
  fields: ENVIRONMENT_FIELDS,
  shows: environmentShows,
  open: async (region, environmentArn) => {
    const { AssuranceClient, UpdateEnvironmentCommand } = await import('@aws-sdk/client-assurance');
    const client = new AssuranceClient({ ...ambientClientDefaults(), region });
    return {
      client,
      send: (fields) => client.send(new UpdateEnvironmentCommand({ environmentArn, ...fields })),
    };
  },
};
