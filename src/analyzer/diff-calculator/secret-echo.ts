import { isPublicParameter, takenFnIfArms } from '../../deployment/recreate-target-readers.js';
import { isLogRedactedAttribute } from '../../utils/stringify.js';
import { selectIndexPosition } from '../../deployment/intrinsic-resolver/context/refusals.js';
import { isSecretBearingReferenceString } from '../../deployment/no-change-outputs-merge.js';
import type { CloudFormationTemplate } from '../../types/resource.js';

type ReadsOf = (value: unknown) => ReadonlyMap<string, ReadonlySet<string>>;
type Echoes = (ownerId: string, attribute: string) => boolean;

const isNoValue = (item: unknown): boolean =>
  item !== null && typeof item === 'object' && (item as { Ref?: unknown }).Ref === 'AWS::NoValue';

/** The parts the deploy uses: taken `Fn::If` arms, selected items, `Fn::Sub` variables in the text. */
export function usedParts(
  value: unknown,
  conditions: Readonly<Record<string, boolean>> = {}
): unknown {
  return withoutUnusedParts(takenFnIfArms(value, conditions));
}

function withoutUnusedParts(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutUnusedParts);
  if (value === null || typeof value !== 'object') return value;
  const obj = value as Record<string, unknown>;
  const only = Object.keys(obj).length === 1;
  const select = obj['Fn::Select'];
  if (only && Array.isArray(select) && Array.isArray(select[1])) {
    // The deploy drops a no-value item before it counts.
    const items = (select[1] as unknown[]).filter((item) => !isNoValue(item));
    const index = selectIndexPosition(select[0]);
    const untaken = items.some(
      (item) => item !== null && typeof item === 'object' && Object.hasOwn(item, 'Fn::If')
    );
    if (index !== undefined && index < items.length && !untaken) {
      return withoutUnusedParts(items[index]);
    }
    return { 'Fn::Select': [withoutUnusedParts(select[0]), items.map(withoutUnusedParts)] };
  }
  const sub = obj['Fn::Sub'];
  if (only && Array.isArray(sub) && typeof sub[0] === 'string') {
    const text = sub[0];
    const variables = Object.entries((sub[1] ?? {}) as Record<string, unknown>).filter(([name]) =>
      [...text.matchAll(/\$\{([^}]*)\}/g)].some((match) => match[1]!.trim() === name)
    );
    return {
      'Fn::Sub': [
        text,
        Object.fromEntries(variables.map(([name, item]) => [name, withoutUnusedParts(item)])),
      ],
    };
  }
  return Object.fromEntries(
    Object.entries(obj).map(([key, item]) => [key, withoutUnusedParts(item)])
  );
}

/** A list item only a parameter selects is hidden only if every item it may be is. */
function hides(value: unknown, readsOf: ReadsOf, echoes: Echoes): boolean {
  if (typeof value === 'string') return isSecretBearingReferenceString(value);
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => hides(item, readsOf, echoes));
  const obj = value as Record<string, unknown>;
  const select = obj['Fn::Select'];
  if (Array.isArray(select) && Array.isArray(select[1])) {
    const items = select[1] as unknown[];
    return items.length > 0 && items.every((item) => hides(item, readsOf, echoes));
  }
  if ('Ref' in obj || 'Fn::GetAtt' in obj || 'Fn::Sub' in obj) {
    return (
      isSecretBearingReferenceString(JSON.stringify(obj)) ||
      [...readsOf(obj)].some(([id, attrs]) => [...attrs].some((attr) => echoes(id, attr)))
    );
  }
  return Object.values(obj).some((item) => hides(item, readsOf, echoes));
}

/**
 * Whether an attribute repeats a hidden property of its owner. The deploy records such a value
 * masked and never replaces a resource for it.
 */
export function secretEchoOracle(
  template: CloudFormationTemplate,
  readsOf: ReadsOf,
  conditions: Readonly<Record<string, boolean>> = {},
  /** Whether the record of an attribute under another name holds one. */
  recordHides: Echoes = () => false
): Echoes {
  const verdicts = new Map<string, boolean>();
  const echoes = (ownerId: string, attribute: string): boolean => {
    if (!Object.hasOwn(template.Resources, ownerId)) {
      return template.Parameters !== undefined && Object.hasOwn(template.Parameters, ownerId)
        ? !isPublicParameter(template, ownerId)
        : false;
    }
    const owner = template.Resources[ownerId]!;
    if (isLogRedactedAttribute(owner.Type, attribute)) return true;
    const property = attribute.split('.')[0]!;
    if (!Object.hasOwn(owner.Properties ?? {}, property)) return recordHides(ownerId, attribute);
    const site = `${ownerId}.${property}`;
    const known = verdicts.get(site);
    if (known !== undefined) return known;
    verdicts.set(site, false);
    const value = usedParts(owner.Properties![property], conditions);
    const verdict = hides(value, readsOf, echoes);
    verdicts.set(site, verdict);
    return verdict;
  };
  return echoes;
}

/**
 * Whether a template leaf reads a value `moves` names and nothing hidden: one hidden part makes the
 * deploy unable to compare the whole leaf.
 */
export function visibleMove(
  readsOf: ReadsOf,
  echoesSecret: Echoes,
  moves: (ownerId: string, attribute: string) => boolean
): (leaf: unknown) => boolean {
  return (leaf) =>
    [...readsOf(leaf)].some(([id, attrs]) => [...attrs].some((attr) => moves(id, attr))) &&
    !hides(leaf, readsOf, echoesSecret);
}
