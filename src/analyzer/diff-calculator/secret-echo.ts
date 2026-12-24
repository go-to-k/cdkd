import { isPublicParameter, takenFnIfArms } from '../../deployment/recreate-target-readers.js';
import { isLogRedactedAttribute } from '../../utils/stringify.js';
import { selectIndexPosition } from '../../deployment/intrinsic-resolver/context/refusals.js';
import type { CloudFormationTemplate } from '../../types/resource.js';

const SECRET_REFERENCE = /\{\{resolve:(?:secretsmanager|ssm-secure):/;

/** The parts of a template value the deploy uses: taken `Fn::If` arms and selected list items. */
export function usedParts(
  value: unknown,
  conditions: Readonly<Record<string, boolean>> = {}
): unknown {
  return selectedItems(takenFnIfArms(value, conditions));
}

function selectedItems(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(selectedItems);
  if (value === null || typeof value !== 'object') return value;
  const select = (value as Record<string, unknown>)['Fn::Select'];
  if (Object.keys(value).length === 1 && Array.isArray(select) && Array.isArray(select[1])) {
    const index = selectIndexPosition(select[0]);
    const items = select[1] as unknown[];
    if (index !== undefined && index < items.length) return selectedItems(items[index]);
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, selectedItems(item)]));
}

/**
 * Whether an attribute repeats a property of its owner that a `NoEcho` parameter, a secret
 * reference or a credential feeds. The deploy records such a value masked and never replaces a
 * resource for it.
 */
export function secretEchoOracle(
  template: CloudFormationTemplate,
  readsOf: (value: unknown) => ReadonlyMap<string, ReadonlySet<string>>,
  conditions: Readonly<Record<string, boolean>> = {}
): (ownerId: string, attribute: string) => boolean {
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
    if (!Object.hasOwn(owner.Properties ?? {}, property)) return false;
    const site = `${ownerId}.${property}`;
    const known = verdicts.get(site);
    if (known !== undefined) return known;
    verdicts.set(site, false);
    const value = usedParts(owner.Properties![property], conditions);
    const verdict =
      SECRET_REFERENCE.test(JSON.stringify(value) ?? '') ||
      [...readsOf(value)].some(([id, attrs]) => [...attrs].some((a) => echoes(id, a)));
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
  readsOf: (value: unknown) => ReadonlyMap<string, ReadonlySet<string>>,
  echoesSecret: (ownerId: string, attribute: string) => boolean,
  moves: (ownerId: string, attribute: string) => boolean
): (leaf: unknown) => boolean {
  return (leaf) => {
    if (SECRET_REFERENCE.test(JSON.stringify(leaf) ?? '')) return false;
    const reads = [...readsOf(leaf)].flatMap(([id, attrs]) =>
      [...attrs].map((attr) => [id, attr] as const)
    );
    return (
      reads.some(([id, attr]) => moves(id, attr)) &&
      !reads.some(([id, attr]) => echoesSecret(id, attr))
    );
  };
}
