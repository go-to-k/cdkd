import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * go-to-k/cdkd#8001 — every provider `update()` that REPLACES the resource
 * (returns `wasReplaced` other than a literal `false`) declares which order it
 * replaced in. The rollback reverses a replacement create-first unless the
 * journal says the old resource was deleted first (`oldDeletedBeforeCreate`,
 * go-to-k/cdkd#4690), and only the provider knows: an SNS subscription
 * replaced delete-first and reversed create-first collides on its topic +
 * protocol + endpoint, and the rollback fails.
 *
 * A file that starts returning `wasReplaced` fails here until it is
 * classified, and a `delete-first` file must report `oldDeletedBeforeCreate`.
 * `revert-never-replaces-6638.test.ts` pins the flag on each site's result.
 */
type Order =
  /** Deletes the old resource, then creates the new one: must set `oldDeletedBeforeCreate`. */
  | 'delete-first'
  /** Creates the new resource, then deletes the old one: the default reversal fits. */
  | 'create-first'
  /** One atomic call swaps them (a Route 53 change batch): no window between. */
  | 'atomic'
  /** Creates a new resource and deletes nothing (a legacy placeholder id). */
  | 'no-delete'
  /** Leaves the old id for the engine's post-success cleanup (`oldPhysicalIdLeftForCleanup`). */
  | 'engine-cleanup';

const ORDER: Record<string, Order> = {
  'src/provisioning/providers/sns-subscription-provider.ts': 'delete-first',
  'src/provisioning/providers/ec2/route.ts': 'delete-first',
  'src/provisioning/providers/ec2/sg-ingress-update.ts': 'delete-first',
  'src/provisioning/providers/acm-certificate/update.ts': 'create-first',
  'src/provisioning/providers/iam-role/update.ts': 'create-first',
  'src/provisioning/providers/iam-managed-policy/update.ts': 'create-first',
  'src/provisioning/providers/apigateway/resource-deployment.ts': 'create-first',
  'src/provisioning/providers/route53/record-set.ts': 'atomic',
  'src/provisioning/providers/wait-condition-handle-provider.ts': 'no-delete',
  'src/provisioning/providers/custom-resource/create-update.ts': 'engine-cleanup',
};

const ROOT = join(import.meta.dirname, '..', '..', '..');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (name.endsWith('.ts')) out.push(p);
  }
  return out;
}

/** Strip comments, so a prose mention is never a site. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/** A returned `wasReplaced` that is not the literal `false`: `: true`, `: <expr>`, or shorthand. */
const REPLACING = /\bwasReplaced\s*:\s*(?!false\b)[^\s,}]|^\s*wasReplaced\s*,/m;

const population = sourceFiles(join(ROOT, 'src', 'provisioning'))
  .filter((f) => REPLACING.test(code(readFileSync(f, 'utf8'))))
  .map((f) => relative(ROOT, f));

describe('provider update() replacements declare their order (go-to-k/cdkd#8001)', () => {
  it('finds the population it claims to cover', () => {
    // A literal floor: a scanner that silently matches nothing must fail.
    expect(population.length).toBeGreaterThanOrEqual(10);
  });

  it('every replacing provider is classified', () => {
    const unclassified = population.filter((f) => !(f in ORDER));
    expect(unclassified, 'classify each in ORDER (and set oldDeletedBeforeCreate when delete-first)').toEqual([]);
  });

  it('no classified file is stale', () => {
    expect(Object.keys(ORDER).filter((f) => !population.includes(f))).toEqual([]);
  });

  it.each(Object.entries(ORDER))('%s (%s) reports oldDeletedBeforeCreate exactly when delete-first', (file, order) => {
    const reports = /\boldDeletedBeforeCreate\s*:/.test(code(readFileSync(join(ROOT, file), 'utf8')));
    expect(reports).toBe(order === 'delete-first');
  });
});
