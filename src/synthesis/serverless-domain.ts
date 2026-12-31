import { defineOwnKey } from '../utils/own-keys.js';
import { type Alias, renameReads } from './renamed-reads.js';
import { serverlessPlaces, valuesAt } from './serverless-auth.js';
import { type Bag, isBag } from './template-reads.js';

const APIS = ['Api', 'HttpApi', 'WebSocketApi'];
/** The translator takes a function here for no base path at all. */
const READ = 'BasePath';

/** Whether an ID derived from what stands at `path` belongs to a domain or its records. */
export const isDomainPath = (path: string): boolean => path.includes('.Properties.Domain.');

/**
 * Points the reads in each `Domain` of an API at aliases that are the same on every run.
 * `AWS::Serverless` hashes them into the logical IDs of a domain name and its records, which must
 * outlive a deploy, unlike those of a version or a deployment.
 */
export function renameDomainReads(
  template: Bag,
  aliases: readonly Alias[]
): { template: Bag; used: Alias[] } {
  const domains = new Set(
    [
      ...serverlessPlaces(template)
        .filter(({ type }) => APIS.includes(type))
        .flatMap(({ resource }) => valuesAt(resource, ['Properties', 'Domain'])),
      ...APIS.flatMap((type) => valuesAt(template['Globals'], [type, 'Domain'])),
    ].map(({ value }) => value)
  );
  const used = new Set<Alias>();
  const swap = (node: unknown, inside: boolean): unknown => {
    if (Array.isArray(node)) return node.map((n) => swap(n, inside));
    if (!isBag(node)) return node;
    const out: Bag = {};
    for (const [key, value] of Object.entries(node)) {
      if (!inside) {
        defineOwnKey(out, key, swap(value, domains.has(value)));
      } else if (key === READ) {
        defineOwnKey(out, key, value);
      } else {
        const renamed = renameReads({ value }, aliases, undefined, true);
        renamed.used.forEach((alias) => used.add(alias));
        defineOwnKey(out, key, renamed.template['value']);
      }
    }
    return out;
  };
  const swapped = domains.size === 0 ? template : (swap(template, false) as Bag);
  return { template: swapped, used: [...used] };
}
