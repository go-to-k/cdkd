/**
 * Class closure for go-to-k/cdkd#9628: the model Cloud Control reads back lacks a member its own
 * schema requires, so every patch that leaves that property alone is refused.
 *
 * Over every nested object of the checked-in schemas that requires a member, both callers (a
 * template bag, a drift revert's read-back), and a fake AWS that validates the whole request.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const createOnly = vi.hoisted(() => vi.fn());
const readOnly = vi.hoisted(() => vi.fn());

vi.mock('../../../src/provisioning/create-only-properties.js', async (original) => ({
  ...(await original<object>()),
  getCreateOnlyPropertyPaths: createOnly,
}));
vi.mock('../../../src/provisioning/read-only-properties.js', async (original) => ({
  ...(await original<object>()),
  getReadOnlyPropertyPaths: readOnly,
}));

import { SECRET_MASK } from '../../../src/deployment/secret-redaction/pairs.js';
import { appliedModel, isPlainObject } from '../../../src/provisioning/cc-patch-model.js';
import { sendWithEmptyKeyRetry } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import { immutablePathsBeyondSchema } from '../../../src/provisioning/cc-update-immutable-paths.js';
import { ccUpdateRefusedRows } from '../../../src/provisioning/cc-update-refused-members.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { CFN_REFUSED_NESTED_REQUIRED } from '../../../src/provisioning/nested-required.generated.js';

type Bag = Record<string, unknown>;
type Node = { [key: string]: Node | string[] };

const OBJECTS = [...CFN_REFUSED_NESTED_REQUIRED].flatMap(([type, json]) => {
  const found: { type: string; path: string[]; required: string[] }[] = [];
  const walk = (node: Node, path: string[]): void => {
    const required = (node['$'] as string[] | undefined) ?? [];
    if (path.length > 0 && required.length > 0) found.push({ type, path, required });
    for (const [key, child] of Object.entries(node)) if (key !== '$') walk(child as Node, [...path, key]);
  };
  walk(JSON.parse(json) as Node, []);
  return found;
});

const ROLES = ['declared', 'undeclared', 'createOnly', 'readOnly', 'masked', 'reference'] as const;
type Role = (typeof ROLES)[number];

/** `filled`: AWS adds a list entry without the member. `omitted`: the read leaves it out. */
const SHAPES = ['filled', 'omitted'] as const;

const TOUCHED = 'CdkdTouched';
const patch: JsonPatchOp[] = [{ op: 'replace', path: `/${TOUCHED}`, value: 'new' }];

function violation(root: unknown, path: readonly string[], member: string): string | undefined {
  const at = (node: unknown, rest: readonly string[], pointer: string): string | undefined => {
    if (Array.isArray(node)) {
      return node.map((entry, i) => at(entry, rest, `${pointer}/${i}`)).find((p) => p !== undefined);
    }
    if (!isPlainObject(node)) return undefined;
    if (rest.length === 0) return Object.hasOwn(node, member) ? undefined : pointer;
    return at(node[rest[0]!], rest.slice(1), `${pointer}/${rest[0]!}`);
  };
  return at(root, path, '#');
}

beforeEach(() => {
  createOnly.mockResolvedValue([]);
  readOnly.mockResolvedValue([]);
});

describe('a read model that lacks a required member (go-to-k/cdkd#9628)', () => {
  it('walks every nested object that requires a member', () => {
    expect(OBJECTS.length).toBeGreaterThan(1000);
    expect(OBJECTS).toContainEqual({
      type: 'AWS::ServiceCatalog::ServiceAction',
      path: ['Definition'],
      required: ['Key', 'Value'],
    });
  });

  for (const revert of [false, true]) {
    it(`is sent as the template declares it, once, ${revert ? 'on a drift revert' : 'as in CloudFormation'}`, async () => {
      const seen: Record<string, number> = {};
      for (const [index, { type, path, required }] of OBJECTS.entries()) {
        const role: Role = index % 3 === 0 ? ROLES[(index / 3) % ROLES.length]! : 'declared';
        const shape = SHAPES[Math.floor(index / 7) % 2]!;
        const member = required[index % required.length]!;
        const top = path[0]!;
        if (top === TOUCHED) continue;
        const own = role === 'masked' ? SECRET_MASK : role === 'reference' ? '{{resolve:ssm:p}}' : 'v';
        const whole: Bag = { Other: 'o', [member]: own };
        const wrap = (leaf: unknown): Bag =>
          path.reduceRight<unknown>((child, key) => ({ [key]: child }), leaf) as Bag;
        const declaredTop = wrap(shape === 'filled' ? [whole] : whole);
        const liveTop = wrap(shape === 'filled' ? [{ Other: 'x' }, whole] : { Other: 'o' });
        const template: Bag = { [TOUCHED]: 'new', ...(role !== 'undeclared' && declaredTop) };
        const live: Bag = { [TOUCHED]: 'old', ...liveTop };
        createOnly.mockResolvedValue(role === 'createOnly' ? [[top]] : []);
        readOnly.mockResolvedValue(role === 'readOnly' ? [top] : []);

        const sends: JsonPatchOp[][] = [];
        const announced: string[] = [];
        let now = live;
        let error: unknown;
        try {
          await sendWithEmptyKeyRetry({
            patch,
            desired: revert ? appliedModel(live, patch)! : template,
            desiredIsReadBack: revert,
            retryNamedUndeclaredMembers: !revert,
            declaredMembers: revert ? template : undefined,
            declaredBag: revert ? template : undefined,
            resourceType: type,
            removable: () => Promise.resolve(() => false),
            namedRemovable: () => Promise.resolve(() => false),
            replaceable: () => Promise.resolve(undefined),
            readLiveModel: () => Promise.resolve(structuredClone(now)),
            send: (ops) => {
              sends.push([...ops]);
              const pointer = violation(appliedModel(live, ops)!, path, member);
              if (pointer !== undefined) {
                const text = `Model validation failed (${pointer}: required key [${member}] not found)`;
                return Promise.reject(Object.assign(new Error(text), { name: 'ValidationException' }));
              }
              now = appliedModel(live, patch)!;
              return Promise.resolve('ok');
            },
            onRetry: () => undefined,
            onDeclaredPropertiesSent: (keys) => announced.push(...keys),
          });
        } catch (thrown) {
          error = thrown;
        }

        const fixed =
          immutablePathsBeyondSchema(type).some((p) => p.length === 1 && p[0] === top) ||
          ccUpdateRefusedRows(type).some((r) => r.kind === 'refused' && r.paths.some((p) => p[0] === top));
        // A read-back that lacks the member cannot show that the template's value is the baseline.
        const resent = role === 'declared' && !fixed && !(revert && shape === 'omitted');
        const label = `${type} ${path.join('.')}.${member} ${role} ${shape}`;
        const outcome = fixed ? 'fixed' : `${role} ${shape}`;
        seen[outcome] = (seen[outcome] ?? 0) + 1;
        expect(sends[0], label).toEqual(patch);
        if (resent) {
          expect(error, label).toBeUndefined();
          expect(sends, label).toHaveLength(2);
          expect(sends[1], label).toEqual([
            ...patch,
            { op: 'replace', path: `/${top}`, value: declaredTop[top] },
          ]);
          expect(announced, label).toEqual([top]);
        } else {
          // Another retry can still leave an undeclared property out.
          if (role !== 'undeclared') {
            expect(sends, label).toHaveLength(1);
            expect((error as Error).message, label).toContain(`required key [${member}] not found`);
          }
          const writes = sends.flat().filter((op) => op.op !== 'remove' && op.path !== `/${TOUCHED}`);
          expect(writes, label).toEqual([]);
          expect(announced, label).toEqual([]);
        }
      }
      for (const role of ROLES) for (const shape of SHAPES) {
        expect(seen[`${role} ${shape}`], `${role} ${shape}`).toBeGreaterThan(role === 'declared' ? 300 : 20);
      }
      expect(seen['fixed']).toBeGreaterThan(0);
    }, 30_000);
  }
});
