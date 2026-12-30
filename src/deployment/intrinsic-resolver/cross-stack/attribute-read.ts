import { ownStackOf } from '../../nested-output-templates.js';
import { carriesWholeSecrets, spellsWholeReferences } from '../../nested-output-spelling.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../../rollback-executor/types.js';
import {
  crossStackSourceKey,
  isSingleDynamicReferenceToken,
  redactForState,
} from '../../secret-redaction.js';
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
  const row = Object.hasOwn(context.resources, logicalId)
    ? context.resources[logicalId]
    : undefined;
  if (row?.resourceType !== NESTED_STACK_RESOURCE_TYPE) return undefined;
  const resources = context.template.Resources;
  const templateRow =
    resources !== undefined && Object.hasOwn(resources, logicalId)
      ? resources[logicalId]?.Properties
      : undefined;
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
  const own = ownStackOf(context.template, context.inheritedSecrets, context.parameters);
  const placed =
    carriesWholeSecrets(own, context.outputValue) &&
    spellsWholeReferences(
      own,
      { logicalId, record: row, parameters: recorded?.['Parameters'] },
      attribute,
      read.input
    );
  return placed ? read : undefined;
}
