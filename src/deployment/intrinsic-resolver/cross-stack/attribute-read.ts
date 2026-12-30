import { ownStackOf } from '../../nested-output-templates.js';
import { carriesWholeSecrets, spellsWholeReferences } from '../../nested-output-spelling.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../../rollback-executor/types.js';
import {
  crossStackSourceKey,
  isSingleDynamicReferenceToken,
  redactForState,
} from '../../secret-redaction.js';
import { mentionsDynamicReference } from '../../secret-redaction/recorded-secrecy.js';
import type { ResolverContext } from '../context.js';
import { crossStackReadResolutionOf, type ReadResolution } from './read-resolutions.js';

/**
 * How the text around a secret in a nested stack's output was read, for the output of this stack
 * that holds it: another stack can read only what that output spells. `undefined` keeps the mask.
 */
export function nestedOutputReadOf(
  context: ResolverContext,
  source: Record<string, unknown>,
  output: string
): ReadResolution | undefined {
  if (context.outputValue === undefined) return undefined;
  const secrets = context.recordedSecretValues;
  const key = secrets === undefined ? undefined : crossStackSourceKey(source);
  if (secrets === undefined || key === undefined) return undefined;
  const read = crossStackReadResolutionOf(secrets, key, output);
  if (read?.substitutions.some(({ secret }) => secret) !== true) return undefined;
  if (isSingleDynamicReferenceToken(read.input)) return undefined;
  const argument = source['Fn::GetAtt'];
  const path: unknown = Array.isArray(argument) ? argument.join('.') : argument;
  if (typeof path !== 'string') return undefined;
  const logicalId = path.slice(0, path.indexOf('.'));
  const attribute = path.slice(logicalId.length + 1);
  const text = checkedOutputText(context, logicalId, attribute);
  const own = ownStackOf(context.template, context.inheritedSecrets, context.parameters);
  return text === read.input && carriesWholeSecrets(own, context.outputValue) ? read : undefined;
}

interface OutputRow extends Pick<ResolverContext, 'template' | 'resources' | 'producerSecrets'> {
  inheritedSecrets?: ResolverContext['inheritedSecrets'] | undefined;
  parameters?: ResolverContext['parameters'] | undefined;
}

/** A nested stack's recorded output, if every secret in it is shown to be a whole reference. */
export function checkedOutputText(
  stack: OutputRow,
  logicalId: string,
  attribute: string
): string | undefined {
  const row = Object.hasOwn(stack.resources, logicalId) ? stack.resources[logicalId] : undefined;
  if (row?.resourceType !== NESTED_STACK_RESOURCE_TYPE) return undefined;
  const { attributes = {} } = row;
  const text = Object.hasOwn(attributes, attribute) ? attributes[attribute] : undefined;
  if (typeof text !== 'string' || !mentionsDynamicReference(text)) return undefined;
  const declared = stack.template.Resources ?? {};
  const source = Object.hasOwn(declared, logicalId) ? declared[logicalId]?.Properties : undefined;
  const bag = stack.producerSecrets?.(logicalId);
  // A row written in this run holds its values until it is saved.
  const recorded =
    bag === undefined
      ? row.properties
      : redactForState(row.properties, {
          provenance: 'template-derived',
          secrets: bag,
          source: source ?? {},
          generation: 'same-generation',
        });
  const own = ownStackOf(stack.template, stack.inheritedSecrets, stack.parameters);
  const parameters = recorded?.['Parameters'];
  return spellsWholeReferences(own, { logicalId, record: row, parameters }, attribute, text)
    ? text
    : undefined;
}
