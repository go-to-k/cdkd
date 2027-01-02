/** No aws:cdk:path tag lookup: AWS rejects aws:-prefixed tag writes, so the tag never exists. */

import type { ResourceImportInput } from '../types/resource.js';
import {
  isPasteableIdent,
  isPlainIdent,
  SECRET_REF_MAX_CODE_POINTS,
} from '../utils/display-safe.js';
import { commandHole, pasteableCommand } from '../utils/pasteable-command.js';
import { storedName } from './stored-name.js';
import { COMPOSITE_ID_SEPARATOR, logicalIdShown, resourceTypeShown } from './composite-id.js';

/** A logical id is template text: unguarded in a pasted command, `;`, `$( )` or `'` would execute. */
export function remedyLogicalId(logicalId: string): string {
  return isPasteableIdent(logicalId) ? logicalId : commandHole('logicalId');
}

/** Quote a bare `<name>` placeholder: unquoted it is two redirections that swallow appended flags. */
export function importRemedyCommand(stackName: string | undefined, assignment: string): string {
  return pasteableCommand('cdkd import', [
    stackName !== undefined && isPasteableIdent(stackName)
      ? { literal: stackName }
      : { hole: 'stackName' },
    { literal: '--resource' },
    { literal: assignment.replace(/(?<!')<([A-Za-z]+)>(?!')/g, (_m, n: string) => commandHole(n)) },
  ]).command;
}

export function isPlainImportValue(value: string): boolean {
  return isPlainIdent(value, { maxCodePoints: SECRET_REF_MAX_CODE_POINTS });
}

export function isQuotableImportValue(value: string): boolean {
  return value
    .split(COMPOSITE_ID_SEPARATOR)
    .every((segment) => segment === '' || isPlainImportValue(segment));
}

/** For fragments already inside '...', where a bare `<logicalId>` stays literal. */
export function quotedRemedyLogicalId(logicalId: string): string {
  return isPasteableIdent(logicalId) ? logicalId : '<logicalId>';
}

export function refusalTypeShown(resourceType: string): string {
  return resourceTypeShown(resourceType) === resourceType
    ? resourceType
    : '(resource type not shown: it is not a plain identifier)';
}

export const VALUE_NOT_SHOWN = '(not shown: it is not a plain identifier)';

/**
 * Allows `"{}[]` only because this JSON is never a command argument; its strings stay inside
 * "...".
 */
const PLAIN_JSON = /^[A-Za-z0-9"{}[\]:,._@/+=~-]+$/;

export function isPlainImportJson(value: unknown): boolean {
  const json = JSON.stringify(value);
  return (
    typeof json === 'string' && json.length <= SECRET_REF_MAX_CODE_POINTS && PLAIN_JSON.test(json)
  );
}

/** A property the import cannot resolve, as its error quotes it. */
export function unknownValueShown(value: unknown): string {
  return isPlainImportJson(value) ? JSON.stringify(value) : VALUE_NOT_SHOWN;
}

/**
 * How to import one resource whose lookup needs values the import does not know. The migration
 * records the deployed template, and only a top-level stack takes `--resource`.
 */
export function importAloneAdvice(
  input: ResourceImportInput,
  needs: { literals: readonly string[]; idShape?: string; idIsEnough?: true }
): string {
  const { literals, idShape = 'physicalId', idIsEnough } = needs;
  const write = `Write the literal value of ${literals.join(' and ')} in the template`;
  if (input.stackName.includes('~')) {
    return (
      `${write}. If you declined to retire the CloudFormation stack, run 'cdk deploy' and then the ` +
      `migration again with --force. If it is retired, move the resource to the top-level stack too, because ` +
      `--resource cannot name one in a nested stack, and import it there: --resource ` +
      `${commandHole('newLogicalId')}=${commandHole(idShape)}, without --migrate-from-cloudformation.`
    );
  }
  return (
    `${idIsEnough ? 'Import' : `${write} and import`} only this resource, without ` +
    `--migrate-from-cloudformation: --resource ${remedyLogicalId(input.logicalId)}=` +
    `${commandHole(idShape)}.`
  );
}

/** For a type AWS finds only through another resource, whose id the import does not know. */
export function unknownParentError(
  input: ResourceImportInput,
  parent: { noun: string; property: string; shape: string; lookedUpBy: readonly string[] }
): Error {
  const { noun, property, shape, lookedUpBy } = parent;
  const sameRun = input.stackName.includes('~')
    ? ''
    : `If the ${noun} is in this stack, import it in the same run ` +
      `(--resource ${commandHole('parentLogicalId')}=${commandHole('parentId')}, with --force when ` +
      `it is in state already). Otherwise: `;
  return new Error(
    `Cannot look up ${refusalTypeShown(input.resourceType)} ${logicalIdShown(input.logicalId)}: ` +
      `AWS finds it only through its ${noun}, and ${property} ` +
      `${unknownValueShown(input.properties[property])} is not known as ` +
      `${shape} during import. ${sameRun}${importAloneAdvice(input, { literals: lookedUpBy })} ` +
      `The reference in ${property} can go back after the import.`
  );
}

export function readNameProperty(
  input: ResourceImportInput,
  propertyName: string
): string | undefined {
  const value = input.properties?.[propertyName];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Does not verify the resource exists; callers must follow up with a Head/Get/Describe. */
export function resolveExplicitPhysicalId(
  input: ResourceImportInput,
  nameProperty: string | null
): string | undefined {
  if (input.knownPhysicalId) return input.knownPhysicalId;
  if (nameProperty) {
    const name = readNameProperty(input, nameProperty);
    if (name) return storedName(input.resourceType, name);
  }
  return undefined;
}

export interface AwsTag {
  Key?: string | undefined;
  Value?: string | undefined;
}

/** aws:-prefixed tags are not in state Tags, so keeping them reports false drift. */
export function normalizeAwsTagsToCfn(
  tags:
    | readonly AwsTag[]
    | readonly { TagKey?: string | undefined; TagValue?: string | undefined }[]
    | readonly { key?: string | undefined; value?: string | undefined }[]
    | Record<string, string | undefined>
    | undefined
    | null
): Array<{ Key: string; Value: string }> {
  if (!tags) return [];
  const out: Array<{ Key: string; Value: string }> = [];
  if (Array.isArray(tags)) {
    for (const t of tags) {
      const obj = t as Record<string, unknown>;
      const k =
        (typeof obj['Key'] === 'string' ? obj['Key'] : undefined) ??
        (typeof obj['TagKey'] === 'string' ? obj['TagKey'] : undefined) ??
        (typeof obj['key'] === 'string' ? obj['key'] : undefined);
      const v =
        (typeof obj['Value'] === 'string' ? obj['Value'] : undefined) ??
        (typeof obj['TagValue'] === 'string' ? obj['TagValue'] : undefined) ??
        (typeof obj['value'] === 'string' ? obj['value'] : undefined);
      if (typeof k !== 'string' || k.length === 0) continue;
      if (k.startsWith('aws:')) continue;
      out.push({ Key: k, Value: typeof v === 'string' ? v : '' });
    }
  } else {
    for (const [k, v] of Object.entries(tags)) {
      if (!k || k.startsWith('aws:')) continue;
      out.push({ Key: k, Value: typeof v === 'string' ? v : '' });
    }
  }
  out.sort((a, b) => (a.Key < b.Key ? -1 : a.Key > b.Key ? 1 : 0));
  return out;
}
