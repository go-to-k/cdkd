import type { CloudFormationTemplate } from '../types/resource.js';

/**
 * The same-template IAM users an access key names by a literal `UserName` (IAM user names are
 * case-insensitive). IAM refuses to delete a user with keys, so the key is created after and
 * deleted before such a user, as a `Ref` would order them.
 */
export function literalUsersOfAccessKey(
  template: CloudFormationTemplate | undefined,
  logicalId: string
): string[] {
  const resources = template?.Resources;
  if (resources === undefined || !Object.hasOwn(resources, logicalId)) return [];
  const key = resources[logicalId];
  if (key?.Type !== 'AWS::IAM::AccessKey') return [];
  const name = (key.Properties as Record<string, unknown> | undefined)?.['UserName'];
  if (typeof name !== 'string' || name === '') return [];
  const users: string[] = [];
  for (const [id, resource] of Object.entries(resources)) {
    if (resource?.Type !== 'AWS::IAM::User') continue;
    const userName = (resource.Properties as Record<string, unknown> | undefined)?.['UserName'];
    if (typeof userName === 'string' && userName.toLowerCase() === name.toLowerCase()) {
      users.push(id);
    }
  }
  return users;
}

/** The same edge over recorded state: the key's recorded `UserName` against a user's name. */
export function literalUsersOfAccessKeyRecord(
  resources: Readonly<
    Record<
      string,
      { resourceType: string; physicalId?: string; properties?: Record<string, unknown> }
    >
  >,
  logicalId: string
): string[] {
  const key = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
  if (key?.resourceType !== 'AWS::IAM::AccessKey') return [];
  const name = key.properties?.['UserName'];
  if (typeof name !== 'string' || name === '') return [];
  const users: string[] = [];
  for (const [id, resource] of Object.entries(resources)) {
    if (resource.resourceType !== 'AWS::IAM::User') continue;
    const recorded = resource.properties?.['UserName'];
    const userName = typeof recorded === 'string' ? recorded : resource.physicalId;
    if (typeof userName === 'string' && userName.toLowerCase() === name.toLowerCase()) {
      users.push(id);
    }
  }
  return users;
}
