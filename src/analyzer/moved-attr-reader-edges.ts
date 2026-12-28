import { injectiveKey } from '../state/record-keys.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { TemplateParser } from './template-parser.js';
import {
  moversOfRead,
  SIBLING_MOVED_ATTRS,
  type SiblingMover,
  valuesAt,
} from './diff-calculator/sibling-moved-attrs.js';
import { getAttRefsForPromotion } from './diff-calculator/in-place-promotion.js';

const ORDERING_MOVER_TYPES: ReadonlySet<string> = new Set(
  Object.values(SIBLING_MOVED_ATTRS)
    .flatMap((byAttr) => Object.values(byAttr).flat())
    .filter((mover) => mover.ordersReaders === true)
    .map((mover) => mover.moverType)
);

/** A resource reading an attribute a sibling supplies, with the sibling it must wait for. */
export function movedAttrReaderEdges(
  template: CloudFormationTemplate,
  parser: TemplateParser
): { moverId: string; readerId: string }[] {
  const resources = Object.entries(template.Resources);
  const candidates = resources.filter(([, r]) => ORDERING_MOVER_TYPES.has(r?.Type));
  if (candidates.length === 0) return [];

  const suppliers = new Map<string, string[]>();
  const suppliersOf = (ownerId: string, attribute: string, mover: SiblingMover): string[] => {
    const key = injectiveKey(ownerId, attribute, mover.moverType);
    const known = suppliers.get(key);
    if (known) return known;
    const found = candidates
      .filter(([, r]) => {
        const properties = r.Properties ?? {};
        return (
          r.Type === mover.moverType &&
          (mover.applies?.(properties) ?? true) &&
          mover.paths.some((path) =>
            valuesAt(properties, path).some((value) => parser.extractReferences(value).has(ownerId))
          )
        );
      })
      .map(([id]) => id);
    suppliers.set(key, found);
    return found;
  };

  const edges = new Map<string, { moverId: string; readerId: string }>();
  for (const [readerId, reader] of resources) {
    for (const [ownerId, attributes] of getAttRefsForPromotion(reader?.Properties)) {
      const ownerType = Object.hasOwn(template.Resources, ownerId)
        ? template.Resources[ownerId]?.Type
        : undefined;
      if (ownerType === undefined) continue;
      for (const attribute of attributes) {
        for (const mover of moversOfRead(ownerType, attribute) ?? []) {
          if (mover.ordersReaders !== true) continue;
          for (const moverId of suppliersOf(ownerId, attribute, mover)) {
            if (moverId !== readerId)
              edges.set(injectiveKey(moverId, readerId), { moverId, readerId });
          }
        }
      }
    }
  }
  return [...edges.values()];
}
