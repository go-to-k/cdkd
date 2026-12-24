/**
 * Class closure for go-to-k/cdkd#8165 and #9180: Cloud Control sends back a member AWS filled in,
 * and AWS refuses it beside a declared one, whichever of the two its message names.
 *
 * Over every nested object of the checked-in CloudFormation schemas, with random roles for its
 * members, both callers (a template bag, a drift revert's read-back) and a fake AWS that refuses
 * the filled member while it is in the request.
 */
import { describe, expect, it } from 'vite-plus/test';
import { sendWithEmptyKeyRetry } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import { CFN_REFUSED_CLOSED_OBJECT_MEMBERS } from '../../../src/provisioning/closed-object-members.generated.js';
import { appliedModel, valueAtIndexed } from '../../../src/provisioning/cc-patch-model.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

type Bag = Record<string, unknown>;
type Node = { [key: string]: Node | string[] };
type Role = 'declared' | 'patched' | 'filled' | 'fixed';

const OBJECTS = [...CFN_REFUSED_CLOSED_OBJECT_MEMBERS].flatMap(([type, json]) => {
  const found: { type: string; path: string[]; members: string[] }[] = [];
  const walk = (node: Node, path: string[]): void => {
    const members = (node['$'] as string[] | undefined) ?? [];
    if (path.length > 0 && members.length >= 2) found.push({ type, path, members });
    for (const [key, child] of Object.entries(node)) if (key !== '$') walk(child as Node, [...path, key]);
  };
  walk(JSON.parse(json) as Node, []);
  return found;
});

let seed = Number(process.env['CDKD_PBT_SEED'] ?? 9180);
const pick = (count: number): number => (seed = (seed * 48271) % 2147483647) % count;

const lower = (name: string): string => name.charAt(0).toLowerCase() + name.slice(1);
const words = (name: string): number =>
  (name.match(/[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+/g) ?? []).length;

const refusal = (text: string): Error =>
  Object.assign(new Error(`UPDATE failed for R: ${text} (Service: X, Status Code: 400)`), {
    name: 'CloudControlOperationFailedError',
    ccOperation: 'UPDATE',
    ccErrorCode: 'InvalidRequest',
  });

/** `leaf` below `path`, with a one-element list at each step `lists` marks. */
function nested(path: readonly string[], lists: readonly boolean[], leaf: Bag): Bag {
  return path.reduceRight<Bag>((child, key, i) => ({ [key]: lists[i] ? [child] : child }), leaf);
}

interface Outcome {
  sends: JsonPatchOp[][];
  announced: string[];
  error: unknown;
}

async function run(args: {
  type: string;
  live: Bag;
  template: Bag;
  patch: JsonPatchOp[];
  revert: boolean;
  fixed: (at: readonly string[]) => boolean;
  answer: (request: Bag) => Error | undefined;
}): Promise<Outcome> {
  const { live, template, patch, revert } = args;
  const out: Outcome = { sends: [], announced: [], error: undefined };
  let now = live;
  try {
    await sendWithEmptyKeyRetry({
      patch,
      desired: revert ? appliedModel(live, patch)! : template,
      desiredIsReadBack: revert,
      retryNamedUndeclaredMembers: !revert,
      recordedTemplate: revert ? template : undefined,
      resourceType: args.type,
      removable: () => Promise.resolve(() => true),
      namedRemovable: () => Promise.resolve((at) => !args.fixed(at)),
      replaceable: () => Promise.resolve(undefined),
      readLiveModel: () => Promise.resolve(structuredClone(now)),
      send: (ops) => {
        out.sends.push([...ops]);
        const request = appliedModel(live, ops)!;
        const refused = args.answer(request);
        if (refused) return Promise.reject(refused);
        // AWS fills the member in again.
        now = appliedModel(live, patch)!;
        return Promise.resolve('ok');
      },
      onRetry: () => undefined,
      onNamedMemberRetry: (paths) => out.announced.push(...paths),
      onExclusiveSiblingsRemoved: (paths) => out.announced.push(...paths),
    });
  } catch (error) {
    out.error = error;
  }
  return out;
}

describe('an AWS-filled member excluded by a declared one (go-to-k/cdkd#8165, #9180)', () => {
  it('walks every nested object of the schemas', () => {
    expect(OBJECTS.length).toBeGreaterThan(1000);
    expect(OBJECTS).toContainEqual({
      type: 'AWS::Glue::Schema',
      path: ['CheckpointVersion'],
      members: ['IsLatest', 'VersionNumber'],
    });
  });

  for (const revert of [false, true]) {
    it(`is left out of one re-send, ${revert ? 'on a drift revert' : 'as in CloudFormation'}`, async () => {
      const reached = { declaredNamed: 0, filledNamed: 0, nothingNamed: 0, fixed: 0, patched: 0, listed: 0, exactRequest: 0 };
      for (const { type, path, members } of OBJECTS) {
        const order = [...members].sort(() => pick(3) - 1);
        const [own, filled, ...others] = order as [string, string, ...string[]];
        const roles = new Map<string, Role>([
          [own, pick(3) === 0 ? 'patched' : 'declared'],
          [filled, 'filled'],
          ...others.map((name): [string, Role] => [
            name,
            (['declared', 'patched', 'filled', 'fixed'] as const)[pick(4)]!,
          ]),
        ]);
        const lists = path.map(() => pick(4) === 0);
        const holder = path.flatMap((key, i) => (lists[i] ? [key, '0'] : [key]));
        const at = (name: string): string => `/${[...holder, name].join('/')}`;
        const withRole = (...wanted: Role[]): string[] =>
          members.filter((name) => wanted.includes(roles.get(name)!));
        const values = (names: string[], suffix = ''): Bag =>
          Object.fromEntries(names.map((name) => [name, `v-${name}${suffix}`]));
        const live = { ZzChanged: 'old', ...nested(path, lists, values(members)) };
        const template = {
          ZzChanged: 'new',
          ...nested(path, lists, {
            ...values(withRole('declared')),
            ...values(withRole('patched'), '-new'),
          }),
        };
        const patch: JsonPatchOp[] = [
          { op: 'replace', path: '/ZzChanged', value: 'new' },
          ...withRole('patched').map((name): JsonPatchOp => ({
            op: 'replace',
            path: at(name),
            value: `v-${name}-new`,
          })),
        ];
        const fixed = (tokens: readonly string[]): boolean =>
          roles.get(tokens.at(-1)!) === 'fixed' || tokens.length <= holder.length;
        const held = (request: Bag, name: string): boolean =>
          Object.hasOwn(valueAtIndexed(request, holder) as Bag, name);

        // A one-word name counts only beside its parent, below a compound name.
        const parent = path.at(-1)!;
        const nameable = (name: string): boolean => words(name) >= 2 || path.some((p) => words(p) >= 2);
        const spelled = (name: string): string =>
          words(name) >= 2 ? lower(name) : `${lower(parent)} ${lower(name)}`;
        const cases = [
          { kind: 'declaredNamed', text: `${spelled(own)} or zz${filled}Zz, not both.`, names: own },
          { kind: 'filledNamed', text: `${spelled(filled)} is not applicable.`, names: filled },
          { kind: 'nothingNamed', text: 'The request is invalid.', names: undefined },
        ] as const;
        for (const { kind, text, names } of [cases[pick(3)]!]) {
          const out = await run({
            type,
            live,
            template,
            patch,
            revert,
            fixed,
            answer: (request) => (held(request, filled) ? refusal(text) : undefined),
          });
          const label = JSON.stringify({ type, holder, roles: [...roles], text });
          expect(out.sends[0], label).toEqual(patch);
          if (names === undefined || !nameable(names)) {
            expect(out.sends, label).toHaveLength(1);
            expect((out.error as Error).message, label).toContain(text);
            expect(out.announced, label).toEqual([]);
            if (names === undefined) reached.nothingNamed++;
            continue;
          }
          expect(out.error, label).toBeUndefined();
          expect(out.sends, label).toHaveLength(2);
          expect(out.sends[1]!.slice(0, patch.length), label).toEqual(patch);
          const removed = out.sends[1]!.slice(patch.length);
          expect(removed.every(({ op }) => op === 'remove'), label).toBe(true);
          const paths = removed.map((op) => op.path).sort();
          expect([...out.announced].sort(), label).toEqual(paths);
          // Words of one name can spell another member too, which AWS then names as well.
          if (kind === 'filledNamed') {
            expect(paths, label).toContain(at(filled));
            for (const p of paths) expect(withRole('filled').map(at), label).toContain(p);
          } else {
            const alsoNamed = withRole('filled').some((name) =>
              new RegExp(`(?<![A-Za-z0-9_])(${name}|${lower(name)})(?![A-Za-z0-9_])`).test(text)
            );
            if (alsoNamed) {
              reached[kind]++;
              continue;
            }
            // What a template-only request holds there, beside what AWS lets no update remove.
            const request = valueAtIndexed(appliedModel(live, out.sends[1]!), holder);
            expect(request, label).toEqual({
              ...(valueAtIndexed(template, holder) as Bag),
              ...values(withRole('fixed')),
            });
            reached.exactRequest++;
            if (withRole('fixed').length > 0) reached.fixed++;
            if (withRole('patched').length > 0) reached.patched++;
            if (lists.includes(true)) reached.listed++;
          }
          reached[kind]++;
        }
      }
      for (const [arm, count] of Object.entries(reached)) expect(count, arm).toBeGreaterThan(200);
      expect(reached.exactRequest / reached.declaredNamed).toBeGreaterThan(0.95);
    }, 120_000);
  }

  // Written out by hand: the walk above decides with a copy of the word count under test.
  const NAMES: [string, string, string, boolean][] = [
    ['CheckpointVersion', 'VersionNumber', 'versionNumber is not valid', true],
    ['LogConfig', 'KmsKeyArn', 'KmsKeyArn is not valid', true],
    ['LogConfig', 'KMSKey', 'kmsKey is not valid', true],
    ['LogConfig', 'Mode', 'mode is not valid', false],
    ['LogConfig', 'Mode', 'logConfig.mode is not valid', true],
    ['Policy', 'Mode', 'policy.mode is not valid', false],
    ['LogConfig', 'URL', 'the URL is not valid', false],
    ['LogConfig', 'VersionNumber', 'versionNumbers are not valid', false],
  ];
  it.each(NAMES)('%s.%s, refused with "%s": re-sent %s', async (holder, name, text, resent) => {
    const out = await run({
      type: 'AWS::Example::Thing',
      live: { ZzChanged: 'old', [holder]: { [name]: 'a', ZzFilledIn: 'b' } },
      template: { ZzChanged: 'new', [holder]: { [name]: 'a' } },
      patch: [{ op: 'replace', path: '/ZzChanged', value: 'new' }],
      revert: false,
      fixed: () => false,
      answer: (request) =>
        Object.hasOwn(request[holder] as Bag, 'ZzFilledIn') ? refusal(text) : undefined,
    });
    expect(out.announced).toEqual(resent ? [`/${holder}/ZzFilledIn`] : []);
    expect(out.error === undefined).toBe(resent);
  });

  it('a member that neither the message nor the object relates to a declared one stays', async () => {
    const live = {
      Mode: 'old',
      TopFilled: 'x',
      FirstConfig: { DeclaredName: 'a', FilledName: 'b' },
      SecondConfig: { DeclaredArn: 'c', FilledArn: 'd', InnerConfig: { DeclaredId: 'e' } },
    };
    const template = {
      Mode: 'new',
      FirstConfig: { DeclaredName: 'a' },
      SecondConfig: { DeclaredArn: 'c', InnerConfig: { DeclaredId: 'e' } },
    };
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/Mode', value: 'new' }];
    const removedFor = async (text: string): Promise<string[]> => {
      const out = await run({
        type: 'AWS::Example::Thing', live, template, patch, revert: false,
        fixed: () => false, answer: () => refusal(text),
      });
      return (out.sends[1] ?? []).filter(({ op }) => op === 'remove').map((op) => op.path);
    };
    expect(await removedFor('declaredName is invalid')).toEqual(['/FirstConfig/FilledName']);
    // A top-level sibling can be a setting made outside cdkd.
    expect(await removedFor('firstConfig is invalid')).toEqual([]);
    // The innermost named object has nothing to remove, so the next one out does.
    expect(await removedFor('innerConfig.declaredId is invalid')).toEqual(['/SecondConfig/FilledArn']);
    live.SecondConfig.InnerConfig = { DeclaredId: 'e', FilledId: 'f' } as never;
    expect(await removedFor('innerConfig.declaredId is invalid')).toEqual([
      '/SecondConfig/InnerConfig/FilledId',
    ]);
    expect(await removedFor('Access denied: declaredName')).toEqual([]);
    expect(await removedFor('Rate exceeded for declaredName')).toEqual([]);
    // An op of the update itself writes a member the template lacks (a companion it needs).
    patch.push({ op: 'replace', path: '/FirstConfig/FilledName', value: 'b2' });
    expect(await removedFor('declaredName is invalid')).toEqual([]);
  });
});
