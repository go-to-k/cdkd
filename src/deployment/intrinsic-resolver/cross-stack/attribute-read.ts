import { currentChildTemplate } from '../../nested-output-templates.js';
import { spellsWholeReferences, withoutReferencePadding } from '../../nested-output-spelling.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../../rollback-executor/types.js';
import {
  crossStackSourceKey,
  isSingleDynamicReferenceToken,
  redactForState,
} from '../../secret-redaction.js';
import { noteUnmovedOutputText } from '../../secret-redaction/attribute-secret-texts.js';
import { mentionsDynamicReference } from '../../secret-redaction/recorded-secrecy.js';
import type { ResolverContext } from '../context.js';
import { crossStackReadResolutionOf, type ReadResolution } from './read-resolutions.js';

/**
 * How the text around a secret in a nested stack's output was read, for the leaf that holds it.
 * `undefined` keeps that leaf the mask: the record may hold more of the secret than its reference,
 * or this run replaced a text it cannot compare, which an older mask could hide a change of.
 */
export function nestedOutputReadOf(
  context: ResolverContext,
  source: Record<string, unknown>,
  output: string
): ReadResolution | undefined {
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
  const row = Object.hasOwn(context.resources, logicalId)
    ? context.resources[logicalId]
    : undefined;
  if (row?.resourceType !== NESTED_STACK_RESOURCE_TYPE) return undefined;
  const templateRow = context.template.Resources?.[logicalId]?.Properties;
  const bag = context.producerSecrets?.(logicalId);
  // A row written in this run holds its values until it is saved.
  const recorded =
    bag === undefined
      ? row.properties
      : redactForState(row.properties, {
          provenance: 'template-derived',
          secrets: bag,
          source: templateRow ?? {},
          generation: 'same-generation',
        });
  const whole = spellsWholeReferences(
    {
      logicalId,
      record: row,
      template: context.template,
      child: currentChildTemplate(logicalId),
      parameters: recorded?.['Parameters'],
      own: { inherited: context.inheritedSecrets, values: context.parameters },
    },
    attribute,
    read.input
  );
  if (!whole) return undefined;
  const prior = context.priorAttributeText?.(logicalId, attribute);
  if (prior !== undefined) {
    if (typeof prior !== 'string' || !mentionsDynamicReference(prior)) return undefined;
    if (withoutReferencePadding(prior) !== withoutReferencePadding(read.input)) return read;
  }
  noteUnmovedOutputText(secrets, read.input);
  return read;
}
