/**
 * CloudFormation ignores most declared read-only values. Whether Cloud Control does is decided per
 * Region: some refuse the create, naming every such path, and make nothing; others accept it.
 */
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../../deployment/retryable-errors/marks.js';
import {
  CFN_APPLIED_READ_ONLY_PATHS,
  dropDeclaredReadOnlyPaths,
} from '../cc-declared-read-only-paths.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../create-only-snapshot.generated.js';
import { PRIMARY_IDENTIFIER_SNAPSHOT } from '../primary-identifier-snapshot.generated.js';
import { READ_ONLY_ELEMENT_PATHS } from '../read-only-element-paths.generated.js';
import { getReadOnlyPropertyPathsWithoutLookup } from '../read-only-properties.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../read-only-snapshot.generated.js';
import { parseReadOnlyPropertyPointers } from '../read-only-paths.js';

type Bag = Record<string, unknown>;

const REFUSAL = /Invalid desired state: readOnlyProperties \[([^\]]*)\] cannot be specified/;

/**
 * Read-only in the schema, but AWS documents them as the way to reference an existing object
 * (`Inline: false`). What CloudFormation does with them is not measured: never drop one silently.
 */
export const DOCUMENTED_INPUT_PATHS: ReadonlyMap<string, readonly string[]> = new Map([
  [
    'AWS::FraudDetector::Detector',
    [
      'AssociatedModels.*.Arn',
      'EventType.Arn',
      'EventType.EntityTypes.*.Arn',
      'EventType.EventVariables.*.Arn',
      'EventType.Labels.*.Arn',
      'Rules.*.Outcomes.*.Arn',
    ],
  ],
  ['AWS::FraudDetector::EventType', ['EntityTypes.*.Arn', 'EventVariables.*.Arn', 'Labels.*.Arn']],
]);

function isDocumentedInput(resourceType: string, path: string): boolean {
  return DOCUMENTED_INPUT_PATHS.get(resourceType)?.includes(path) === true;
}

/** CloudFormation also applies a path its schema marks both read-only and create-only. */
export function readOnlyPathCfnApplies(resourceType: string, path: string): boolean {
  const applied = CFN_APPLIED_READ_ONLY_PATHS.get(resourceType) ?? [];
  if (applied.some((at) => `${path}.`.startsWith(`${at}.`))) return true;
  return (CREATE_ONLY_PATHS_SNAPSHOT.get(resourceType) ?? []).some((at) => at.join('.') === path);
}

export function withReadOnlyElementPaths(
  resourceType: string,
  paths: readonly string[] | undefined
): readonly string[] | undefined {
  const elements = (READ_ONLY_ELEMENT_PATHS.get(resourceType) ?? [])
    .map((path) => path.join('.'))
    .filter((path) => !isDocumentedInput(resourceType, path));
  return elements.length === 0 ? paths : [...(paths ?? []), ...elements];
}

export async function ignoredReadOnlyPaths(resourceType: string): Promise<string[]> {
  const paths =
    withReadOnlyElementPaths(
      resourceType,
      await getReadOnlyPropertyPathsWithoutLookup(resourceType)
    ) ?? [];
  return paths.filter(
    (path) => !readOnlyPathCfnApplies(resourceType, path) && !isDocumentedInput(resourceType, path)
  );
}

/** Only the synchronous refusal: a failed progress event may have made a resource. */
export function refusedReadOnlyPaths(error: unknown): string[] {
  const { name, message } = (error ?? {}) as { name?: unknown; message?: unknown };
  if (name !== 'ValidationException' || typeof message !== 'string') return [];
  const pointers = REFUSAL.exec(message)?.[1]
    ?.split(',')
    .map((pointer) => pointer.trim());
  return parseReadOnlyPropertyPointers(pointers).map((segments) => segments.join('.'));
}

/** A Region that accepts these returns the declared value as the new resource's identifier. */
export function readOnlyIdentifierPaths(resourceType: string): string[] {
  const readOnly = new Set(
    (READ_ONLY_PATHS_SNAPSHOT.get(resourceType) ?? []).map((path) => path.join('.'))
  );
  return parseReadOnlyPropertyPointers(PRIMARY_IDENTIFIER_SNAPSHOT.get(resourceType))
    .map((segments) => segments.join('.'))
    .filter((path) => readOnly.has(path) && !readOnlyPathCfnApplies(resourceType, path));
}

async function requiredProperty(resourceType: string): Promise<(at: readonly string[]) => boolean> {
  const [{ NESTED_REQUIRED }, { refusedNestedRequired }, { TOP_LEVEL_REQUIRED }] =
    await Promise.all([
      import('../nested-required.generated.js'),
      import('../nested-required.js'),
      import('../top-level-required.generated.js'),
    ]);
  const nested = NESTED_REQUIRED.get(resourceType) ?? refusedNestedRequired(resourceType);
  return (at) => {
    const names = at.filter((segment) => segment !== '*');
    const name = names.pop();
    if (name === undefined) return false;
    const required =
      names.length === 0 ? TOP_LEVEL_REQUIRED.get(resourceType) : nested?.get(names.join('.'));
    return required?.includes(name) === true;
  };
}

function droppedWarning(logicalId: string, resourceType: string, paths: readonly string[]): string {
  const one = paths.length === 1;
  return (
    safeMsg`${logicalId} (${resourceType}): ${displaySafe(paths.join(', '))} ${one ? 'is' : 'are'} ` +
    `read-only, so cdkd leaves ${one ? 'it' : 'them'} out of the create, as CloudFormation ignores ` +
    `${one ? 'it' : 'them'}: the declared value does NOT reach AWS. Remove ${one ? 'it' : 'them'} ` +
    `from the template.`
  );
}

function outermost(paths: readonly string[]): string[] {
  return paths.filter((path) => !paths.some((other) => path.startsWith(`${other}.`)));
}

export interface CreateWithoutReadOnlyInput<T> {
  logicalId: string;
  resourceType: string;
  properties: Bag;
  warn: (message: string) => void;
  send: (properties: Bag) => Promise<T>;
}

export async function createWithoutReadOnly<T>(
  input: CreateWithoutReadOnlyInput<T>
): Promise<{ response: T; sent: Bag }> {
  const { logicalId, resourceType, warn, send } = input;
  const sent = { ...input.properties };
  const identifiers = readOnlyIdentifierPaths(resourceType).filter((path) =>
    dropDeclaredReadOnlyPaths([sent], [path])
  );
  try {
    const response = await send(sent);
    if (identifiers.length > 0) warn(droppedWarning(logicalId, resourceType, identifiers));
    return { response, sent };
  } catch (error) {
    const refused = refusedReadOnlyPaths(error);
    if (refused.length === 0) throw error;
    const applied = refused.filter((path) => readOnlyPathCfnApplies(resourceType, path));
    const inputs = refused.filter((path) => isDocumentedInput(resourceType, path));
    if (applied.length > 0 || inputs.length > 0) {
      const reason =
        applied.length > 0 ? 'CloudFormation applies it' : 'AWS documents it as an input';
      throw markNonRetryable(
        new ProvisioningError(
          safeMsg`Failed to create resource ${logicalId}: Cloud Control refuses ` +
            safeMsg`${displaySafe(outermost([...applied, ...inputs]).join(', '))} in this Region (the schema marks it read-only), ` +
            `but ${reason}, so cdkd does not create the resource without it. ` +
            'Remove it from the template to create the resource without the value, or create the ' +
            'resource with CloudFormation',
          resourceType,
          logicalId,
          undefined,
          error instanceof Error ? error : undefined
        )
      );
    }
    const required = await requiredProperty(resourceType);
    if (!dropDeclaredReadOnlyPaths([sent], refused, undefined, required)) throw error;
    const response = await send(sent);
    warn(droppedWarning(logicalId, resourceType, [...identifiers, ...outermost(refused)]));
    return { response, sent };
  }
}
