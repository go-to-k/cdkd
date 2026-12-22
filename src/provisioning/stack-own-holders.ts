import { getStackRecords, type JournaledWrite } from '../deployment/stack-records-scope.js';
import { isUsableIdentityValue } from '../deployment/recorded-identity-attributes.js';
import { scalarText } from './comparable-scalars.js';

export interface StackOwnHolder {
  readonly name: string;
  readonly id?: string | undefined;
}

/**
 * Fails safe: an unreadable name yields no holder, so the delete refuses rather than strips. IAM
 * names are case-insensitive.
 */
export function stackOwnHolders(resourceType: string, physicalId: string): StackOwnHolder[] {
  const view = getStackRecords();
  if (view === undefined) return [];
  const sources: JournaledWrite[] = [];
  for (const [lid, record] of view.live()) {
    if (view.retainedLeaving?.(lid) !== true) sources.push(record);
  }
  for (const write of view.journaledWrites?.() ?? []) sources.push(write);
  const target = physicalId.toLowerCase();
  const names = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.map(scalarText).filter((v): v is string => typeof v === 'string')
      : [];
  const holders: StackOwnHolder[] = [];
  const add = (name: unknown, id: unknown): void => {
    if (!isUsableIdentityValue(name)) return;
    holders.push({ name, ...(isUsableIdentityValue(id) && { id }) });
  };
  for (const source of sources) {
    const properties = source.properties ?? {};
    if (resourceType === 'AWS::IAM::Role' && source.resourceType === 'AWS::IAM::InstanceProfile') {
      if (names(properties['Roles']).some((role) => role.toLowerCase() === target)) {
        add(source.physicalId, source.attributes?.['InstanceProfileId']);
      }
    } else if (resourceType === 'AWS::IAM::Group' && source.resourceType === 'AWS::IAM::User') {
      if (names(properties['Groups']).some((group) => group.toLowerCase() === target)) {
        add(source.physicalId, source.attributes?.['UserId']);
      }
    } else if (
      resourceType === 'AWS::IAM::Group' &&
      source.resourceType === 'AWS::IAM::UserToGroupAddition'
    ) {
      const group = scalarText(properties['GroupName']);
      if (typeof group === 'string' && group.toLowerCase() === target) {
        for (const user of names(properties['Users'])) add(user, undefined);
      }
    }
  }
  return holders;
}

/**
 * If any source recorded an id, the live holder must match one, even when another source names it
 * without an id.
 */
export function isStackOwnHolder(
  holders: readonly StackOwnHolder[],
  name: string,
  liveId: string | undefined
): boolean {
  const key = name.toLowerCase();
  const named = holders.filter((holder) => holder.name.toLowerCase() === key);
  if (named.length === 0) return false;
  const ids = named.flatMap((holder) => (holder.id === undefined ? [] : [holder.id]));
  return ids.length === 0 || (liveId !== undefined && ids.includes(liveId));
}

export function heldText(held: { names: string[]; truncated: boolean }): string {
  if (held.names.length === 0) return 'past the first page of the listing';
  return `${held.names.join(', ')}${held.truncated ? ', and more' : ''}`;
}
