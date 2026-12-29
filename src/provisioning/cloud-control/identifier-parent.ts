import { GetResourceCommand } from '@aws-sdk/client-cloudcontrol';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import { COMPOSITE_ID_SEPARATOR } from '../composite-id.js';
import { PRIMARY_IDENTIFIER_SNAPSHOT } from '../primary-identifier-snapshot.generated.js';
import { CloudControlOperationFailedError } from './shared.js';

export interface IdentifierParent {
  /** Position of the parent's identifier among the child's `|`-joined segments. */
  index: number;
  parentType: string;
}

/**
 * Types another property scopes beside the identifier: a read by the identifier alone looks in the
 * account's own Data Catalog, so it proves nothing for a child of another catalog.
 */
const PARENTS_SCOPED_ELSEWHERE: ReadonlySet<string> = new Set(['AWS::Glue::Database']);

const PROPERTIES_PREFIX = '/properties/';

function splitType(type: string): { service: string; name: string } | undefined {
  const segments = type.split('::');
  if (segments.length !== 3) return undefined;
  return { service: `${segments[0]}::${segments[1]}`, name: segments[2]! };
}

/** `WindowId` -> `Window`; empty for a bare `Id` / `Arn` / `Name`, which says nothing of a parent. */
function referentOf(field: string): string {
  return field.replace(/(Identifier|Id|Arn|ARN|Name)$/, '');
}

/** The service's types identified by that one field alone. */
function typesIdentifiedBy(service: string, pointer: string): string[] {
  return [...PRIMARY_IDENTIFIER_SNAPSHOT]
    .filter(
      ([type, own]) =>
        own.length === 1 && own[0] === pointer && splitType(type)?.service === service
    )
    .map(([type]) => type);
}

/**
 * The parents a composite identifier names: a segment whose field alone identifies exactly one
 * type of the same service, and whose name says it refers to that type.
 */
export function identifierParentsOf(resourceType: string): IdentifierParent[] {
  const pointers = PRIMARY_IDENTIFIER_SNAPSHOT.get(resourceType);
  const child = splitType(resourceType);
  if (child === undefined || pointers === undefined || pointers.length < 2) return [];
  return pointers.flatMap((pointer, index) => {
    if (!pointer.startsWith(PROPERTIES_PREFIX)) return [];
    const referent = referentOf(pointer.slice(PROPERTIES_PREFIX.length));
    if (referent === '' || child.name.endsWith(referent)) return [];
    const parents = typesIdentifiedBy(child.service, pointer).filter((type) =>
      splitType(type)!.name.endsWith(referent)
    );
    if (parents.length !== 1 || PARENTS_SCOPED_ELSEWHERE.has(parents[0]!)) return [];
    return [{ index, parentType: parents[0]! }];
  });
}

/** Whether the text holds the value as a word of its own, not as part of a longer id or path. */
function names(text: string, value: string): boolean {
  for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) {
    const opens = /(?:^|[\s'"`([{<=,])$/.test(text.slice(0, at));
    const closes = /^(?:$|[\s'"`)\]}>,;]|[.:](?:\s|$))/.test(text.slice(at + value.length));
    if (opens && closes) return true;
  }
  return false;
}

/**
 * True when the delete's NotFound is about a parent in the child's own identifier, naming no other
 * part of it, and that parent reads as gone. A parent read that fails any other way proves nothing.
 */
export async function namedParentIsGone(
  this: CloudControlProvider,
  resourceType: string,
  physicalId: string,
  error: unknown
): Promise<boolean> {
  if (!(error instanceof CloudControlOperationFailedError)) return false;
  // The logical id in front of the handler's own message is the template's, not AWS's.
  const prefix = `DELETE failed for ${error.logicalId}: `;
  if (!error.message.startsWith(prefix)) return false;
  const handlerMessage = error.message.slice(prefix.length);
  const segments = physicalId.split(COMPOSITE_ID_SEPARATOR);
  if (segments.length !== PRIMARY_IDENTIFIER_SNAPSHOT.get(resourceType)?.length) return false;
  for (const { index, parentType } of identifierParentsOf(resourceType)) {
    const parentId = segments[index]!;
    if (parentId === '' || !names(handlerMessage, parentId)) continue;
    if (segments.some((own, i) => i !== index && (own === '' || handlerMessage.includes(own)))) {
      continue;
    }
    try {
      await this.cloudControlClient.send(
        new GetResourceCommand({ TypeName: parentType, Identifier: parentId })
      );
    } catch (readError) {
      if ((readError as { name?: unknown } | null)?.name === 'ResourceNotFoundException') {
        return true;
      }
    }
  }
  return false;
}
