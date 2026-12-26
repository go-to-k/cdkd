import type { DeployEngine } from '../deploy-engine.js';
import { eachAttributeRead } from '../nested-output-reads.js';
import { takenFnIfArms } from '../recreate-target-readers.js';
import { propertyNamedBy } from '../secret-redaction/repeated-property.js';
import {
  dynamicReferenceTokens,
  isSingleDynamicReferenceToken as isSingleReference,
  redactForState,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import { provenPublicValue } from '../secret-redaction/mask-only.js';
import { mentionsMask } from '../secret-redaction/recorded-secrecy.js';
import { keyOrderFreeJson } from '../deploy-value-equality.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../secret-redaction/nested-stack/parameter-tables.js';
import type { ResourceState } from '../../types/state.js';

/** Whether `source` reads an attribute of `producer` that repeats the property of that name. */
export function readsPropertyOf(
  source: unknown,
  producer: string,
  properties: Readonly<Record<string, unknown>> | undefined
): boolean {
  let reads = false;
  eachAttributeRead(source, (target, attribute) => {
    reads ||= target === producer && propertyNamedBy(properties, attribute ?? '') !== undefined;
  });
  return reads;
}

const TEXT_INTRINSICS: ReadonlySet<string> = new Set(['Fn::Join', 'Fn::Select', 'Fn::Split']);

/** Whether `source` is built from literals, pseudo parameters and parameters that hold a reference. */
export function readsOnlyReferenceParameters(
  source: unknown,
  parameters: Readonly<Record<string, unknown>> | undefined
): boolean {
  if (source === null || typeof source !== 'object') return true;
  if (Array.isArray(source)) {
    return source.every((item) => readsOnlyReferenceParameters(item, parameters));
  }
  return Object.entries(source).every(([key, value]) => {
    if (key === 'Ref' && typeof value === 'string') {
      const held = parameters?.[value];
      return value.startsWith('AWS::') || (typeof held === 'string' && isSingleReference(held));
    }
    return TEXT_INTRINSICS.has(key) && readsOnlyReferenceParameters(value, parameters);
  });
}

/** An earlier cdkd stored a public reference that a parameter holds as its text. */
const withPublicValues = (value: unknown, secrets: RecordedSecretValues): unknown =>
  typeof value !== 'string'
    ? value
    : dynamicReferenceTokens(value).reduce((text, token) => {
        const held = provenPublicValue(secrets, token);
        return held === undefined ? text : text.split(token).join(held);
      }, value);

/**
 * Whether `source` reads an output of a nested stack whose recorded text, free of masks, is not the
 * text this run gives it.
 */
export function readsMovedNestedOutput(
  engine: Pick<DeployEngine, 'secretsRun' | 'healBaseline'>,
  source: unknown,
  resources: Readonly<Record<string, ResourceState>>,
  conditions: Record<string, boolean> | undefined
): boolean {
  let moved = false;
  eachAttributeRead(takenFnIfArms(source, conditions ?? {}), (child, name) => {
    if (moved || name?.startsWith('Outputs.') !== true) return;
    const secrets = engine.secretsRun.perResourceSecrets.get(child);
    if (secrets === undefined || !Object.hasOwn(engine.healBaseline, child)) return;
    const textOf = (record: ResourceState | undefined): string | undefined => {
      if (record?.resourceType !== NESTED_STACK_RESOURCE_TYPE) return undefined;
      const { attributes } = record;
      if (attributes === undefined || !Object.hasOwn(attributes, name)) return undefined;
      const stored = redactForState(withPublicValues(attributes[name], secrets), {
        provenance: 'value-scan',
        secrets,
      });
      return stored === undefined || mentionsMask(stored) ? undefined : keyOrderFreeJson(stored);
    };
    const before = textOf(engine.healBaseline[child]);
    const now = Object.hasOwn(resources, child) ? textOf(resources[child]) : undefined;
    moved = before !== undefined && now !== undefined && before !== now;
  });
  return moved;
}
