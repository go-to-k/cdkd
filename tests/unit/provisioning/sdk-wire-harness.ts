import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vite-plus/test';
import type { CreateContext, ResourceProvider, UpdateContext } from '../../../src/types/resource.js';
import { MEMBER_RENAMES, type TypeRenames } from './sdk-wire-member-renames.js';
import { CALL_ROOTS, type CommandRoot } from './sdk-wire-call-roots.js';
import { SDK_UNMODELLED_NESTED_PATHS } from '../../../src/provisioning/sdk-unmodelled-nested-paths.js';
import { describeRevertReadback } from './sdk-wire-revert-readback.js';
import { EMPTY_LIST_SENDS } from './sdk-wire-empty-lists.js';
import { REFUSED_EMPTY_LISTS } from '../../../src/provisioning/refused-empty-lists.js';
import {
  REFUSE_CREATE_EXEMPT_FILE,
  REFUSE_CREATE_UNWIRED,
  refuseCreateExemptFor,
} from './sdk-wire-refuse-create-exempt.js';
import {
  REMOVAL_LEDGER_FILE,
  REMOVAL_RESETS,
  unrecordedRemovalMessage,
} from './sdk-wire-removal-resets.js';
import {
  NESTED_REMOVALS,
  NESTED_REMOVAL_LEDGER_FILE,
  isCfnRequiredMember,
  nestedRemovalMember,
  unrecordedNestedRemovalMessage,
} from './sdk-wire-nested-removals.js';
import {
  COMBINED_REMOVAL_LEDGER_FILE,
  combinedRemovalKey,
  noteCombinedRemovals,
  sendsMemberNamed,
  sendsNoResetOfItsOwn,
  type CombinedRuns,
  skippedResetUnits,
  staleCombinedRemovals,
  unpinnedCombinedRemovals,
  unrecordedCombinedRemovalMessage,
} from './sdk-wire-combined-removals.js';
import {
  NESTED_EMPTY_SENDS,
  emptySendsOfRemoval,
  unrecordedNestedEmptyMessage,
} from './sdk-wire-nested-empty.js';

/**
 * Wraps client classes, not just getAwsClients() instances, so providers' own clients are captured
 * too.
 */

export const ACCOUNT = '123456789012';
export const REGION = 'us-east-1';

const CREDENTIALS = { accessKeyId: 'AKIDFAKE', secretAccessKey: 'fake' };

export const wire: string[] = [];

export const calls: string[] = [];

const sends = { count: 0, reads: 0 };

const inputs: string[] = [];

export type OutputOverride = (input: Record<string, unknown>) => Record<string, unknown>;
let overrides: Record<string, OutputOverride> = {};
export function setOutputOverrides(next: Record<string, OutputOverride> | undefined): void {
  overrides = next ?? {};
}
export function addOutputOverrides(extra: Record<string, OutputOverride>): void {
  overrides = { ...overrides, ...extra };
}

// Not all `Batch` or `Check` verbs are reads: BatchDeleteImage and CheckoutLicense write.
const READ_COMMAND = /^(Get|List|Describe|Head|BatchGet)/;

// @smithy/core/schema tuples: 0 simple, 1 list, 2 map, ±3 struct, 4 union, 9 operation; a number
// is a primitive, a function a lazy ref.

type SchemaRef = unknown;

const deref = (ref: SchemaRef): unknown => (typeof ref === 'function' ? ref() : ref);

function unwrap(ref: SchemaRef): unknown {
  let sc = deref(ref);
  for (;;) {
    if (Array.isArray(sc) && sc.length === 2) sc = deref(sc[0]);
    else if (Array.isArray(sc) && sc[0] === 0) sc = deref(sc[4]);
    else return sc;
  }
}

/**
 * Answering a continuation member paginates forever; omitted at top level only (a nested
 * `SessionToken` is data).
 */
const CONTINUATION = /^Next|Token$|Marker$/;

export type FakeShape = 'full' | 'shallow' | 'bare';
let fakeShape: FakeShape = 'full';
export function setFakeShape(next: FakeShape): void {
  fakeShape = next;
}

function fakeString(member: string): string {
  if (/Arn$|ARN$/.test(member)) return `arn:aws:svc:${REGION}:${ACCOUNT}:fake-${member}`;
  if (/Url$|URL$/.test(member)) return `https://svc.${REGION}.amazonaws.com/${ACCOUNT}/fake`;
  if (member === 'Account') return ACCOUNT;
  return `fake-${member}`;
}

export function fakeValue(
  ref: SchemaRef,
  member = '',
  seen: ReadonlySet<unknown> = new Set()
): unknown {
  const sc = unwrap(ref);
  if (typeof sc === 'number') {
    if (sc >= 64) return sc >= 128 ? {} : [];
    if (sc === 0) return fakeString(member);
    if (sc === 1 || sc === 17 || sc === 19) return 1;
    if (sc === 2) return false;
    if (sc >= 4 && sc <= 7) return new Date(0);
    if (sc === 15) return {};
    if (sc === 21 || sc === 42) return new Uint8Array();
    return undefined;
  }
  if (!Array.isArray(sc)) return undefined;
  if (sc[0] === 1) return [];
  if (sc[0] === 2) return {};
  if (sc[0] === 4) return undefined;
  if (sc[0] === 3 || sc[0] === -3) {
    if (seen.has(sc)) return undefined;
    if (fakeShape === 'shallow' && seen.size >= 2) return undefined;
    const inner = new Set(seen).add(sc);
    const names = sc[4] as string[];
    const refs = sc[5] as SchemaRef[];
    const out: Record<string, unknown> = {};
    names.forEach((name, i) => {
      if (seen.size === 0 && CONTINUATION.test(name)) return;
      const value = fakeValue(refs[i], name, inner);
      if (value !== undefined) out[name] = value;
    });
    return out;
  }
  return undefined;
}

interface SmithyContext {
  commandName?: string;
  __smithy_context?: { operationSchema?: unknown[] };
}

function fakeOutput(context: SmithyContext, input: Record<string, unknown>): unknown {
  const op = context.__smithy_context?.operationSchema;
  if (!Array.isArray(op) || op[0] !== 9) {
    throw new Error(`no operation schema on ${context.commandName ?? '?'}`);
  }
  const generated = (fakeShape === 'bare' ? {} : (fakeValue(op[5]) ?? {})) as Record<
    string,
    unknown
  >;
  const override = overrides[context.commandName ?? ''];
  return { ...generated, ...(override ? override(input) : {}), $metadata: {} };
}

/**
 * SDK idempotency tokens are fresh per call; only these members are normalized, so declared UUIDs
 * are still compared.
 */
const SDK_TOKEN =
  /("(?:ClientToken|ClientRequestToken|CreatorRequestId|UpdaterRequestId)"\s*:\s*")[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/gi;

/**
 * RDS `PreSignedUrl` SigV4 clock parts vary per second; matched raw, encoded and twice encoded.
 * Other URL params are declared values.
 */
const EQ = '(?:=|%3D|%253D)';
const SLASH = '(?:/|%2F|%252F)';
const SIGV4_CLOCK = new RegExp(
  `(X-Amz-Date${EQ})\\d{8}T\\d{6}Z|(X-Amz-Signature${EQ})[0-9a-f]{64}|(${CREDENTIALS.accessKeyId}${SLASH})\\d{8}`,
  'g'
);

function normalizeSdkFilled(text: string): string {
  return text
    .replace(SDK_TOKEN, '$1<token>"')
    .replace(
      SIGV4_CLOCK,
      (_m, date?: string, sig?: string, cred?: string) =>
        `${date ?? sig ?? cred}${date ? '<date>' : sig ? '<signature>' : '<day>'}`
    );
}

function bodyText(body: unknown): string {
  const text =
    typeof body === 'string'
      ? body
      : body instanceof Uint8Array
        ? new TextDecoder().decode(body)
        : JSON.stringify(body ?? null);
  return normalizeSdkFilled(text);
}

let abortOnCall = false;
const ABORTED_AT_FIRST_CALL = 'sdk-wire-harness: aborted at the first write';

const REPLAY_CONTEXT: CreateContext = { replayingState: true };

interface Capturable {
  middlewareStack: { add(middleware: never, options: never): void };
}

function capturing<T extends Capturable>(client: T): T {
  const middleware =
    (_next: unknown, context: SmithyContext) =>
    async (args: { request: unknown; input: Record<string, unknown> }) => {
      const command = context.commandName ?? '';
      const output = fakeOutput(context, args.input);
      const req = args.request as {
        method: string;
        path: string;
        query?: Record<string, unknown>;
        headers: Record<string, string>;
        body?: unknown;
      };
      calls.push(`${command} ${req.path}`);
      if (READ_COMMAND.test(command)) return { output, response: {} };
      if (abortOnCall) throw new Error(ABORTED_AT_FIRST_CALL);
      // Bytes are read off the holder: by the time the replacer gets `v`, a Buffer is already its
      // toJSON.
      const text = JSON.stringify([command, args.input], function (this: unknown, k, v: unknown) {
        const raw = (this as Record<string, unknown>)[k];
        return raw instanceof Uint8Array ? new TextDecoder().decode(raw) : v;
      });
      inputs.push(normalizeSdkFilled(text));
      wire.push(
        JSON.stringify([
          command,
          req.method,
          req.path,
          req.query,
          req.headers['x-amz-target'],
          bodyText(req.body),
        ])
      );
      return { output, response: {} };
    };
  const options = { step: 'build', name: 'wireCapture', priority: 'low' };
  client.middlewareStack.add(middleware as never, options as never);
  // Counted at the first step: a request the SDK's serializer refuses never reaches `build`.
  const sent =
    (next: (args: unknown) => Promise<unknown>, context: SmithyContext) => (args: unknown) => {
      sends.count++;
      if (READ_COMMAND.test(context.commandName ?? '')) sends.reads++;
      return next(args);
    };
  client.middlewareStack.add(sent as never, { step: 'initialize', name: 'wireSends' } as never);
  return client;
}

export function wrapClientModule<M extends Record<string, unknown>>(mod: M, className: string): M {
  const Base = mod[className] as new (config: Record<string, unknown>) => Capturable;
  const Wrapped = class extends Base {
    constructor(config: Record<string, unknown> = {}) {
      super({ ...config, region: config['region'] ?? REGION, credentials: CREDENTIALS });
      capturing(this);
    }
  };
  Object.defineProperty(Wrapped, 'name', { value: className });
  return { ...mod, [className]: Wrapped };
}

export type Bag = Record<string, unknown>;
export type Path = (string | number)[];

export function paths(value: unknown, prefix: Path = []): Path[] {
  if (Array.isArray(value)) {
    return value.flatMap((v, i) => [[...prefix, i], ...paths(v, [...prefix, i])]);
  }
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([k, v]) => [[...prefix, k], ...paths(v, [...prefix, k])]);
  }
  return [];
}

function parentOf(bag: Bag, path: Path): Record<string | number, unknown> {
  let node: Record<string | number, unknown> = bag;
  for (const seg of path.slice(0, -1)) node = node[seg] as Record<string | number, unknown>;
  return node;
}

export function malformed(bag: Bag, path: Path): Bag {
  const copy = structuredClone(bag);
  const node = parentOf(copy, path);
  const last = path[path.length - 1]!;
  const value = node[last];
  node[last] =
    value !== null && typeof value === 'object' ? 'cdkd-malformed' : { 'cdkd-malformed': true };
  return copy;
}

export function without(bag: Bag, path: Path): Bag {
  const copy = structuredClone(bag);
  const node = parentOf(copy, path);
  const last = path[path.length - 1]!;
  if (Array.isArray(node)) node.splice(last as number, 1);
  else delete node[last];
  return copy;
}

export function touchesCreateOnly(
  createOnly: ReadonlySet<string>,
  path: Path,
  bag: Bag
): boolean {
  const dotted = path.filter((seg) => typeof seg === 'string').join('.');
  for (const c of createOnly) {
    if (c === dotted || dotted.startsWith(`${c}.`)) return true;
    const [top, ...rest] = c.split('.');
    if (rest.length === 0 || top !== path[0]) continue;
    const at = valueAt(bag[top!], rest);
    if (!at.resolved) return true;
    if (c.startsWith(`${dotted}.`) && at.value !== undefined) return true;
  }
  return false;
}

/**
 * Must mirror the engine's `valueAtPath` (`createOnlyChangeRequiresReplacement`): unresolved means
 * replace on any change.
 */
function valueAt(value: unknown, segments: string[]): { resolved: boolean; value?: unknown } {
  let current = value;
  for (const segment of segments) {
    if (segment === '*') return { resolved: false };
    if (current === undefined || current === null) return { resolved: true, value: undefined };
    if (typeof current !== 'object' || Array.isArray(current)) return { resolved: false };
    current = (current as Record<string, unknown>)[segment];
  }
  return { resolved: true, value: current };
}

function varied(
  bag: Bag,
  path: Path,
  variant?: { value: unknown },
  members?: readonly unknown[]
): Bag | undefined {
  const copy = structuredClone(bag);
  const node = parentOf(copy, path);
  const last = path[path.length - 1]!;
  const value = node[last];
  const at = members?.findIndex((m) => m === value) ?? -1;
  if (variant) node[last] = variant.value;
  else if (members && at >= 0 && members.length > 1) node[last] = members[(at + 1) % members.length];
  else if (typeof value === 'string' && /^-?\d+$/.test(value)) node[last] = value.startsWith('0')
      ? String(Number(value) + 1).padStart(value.length, '0')
      : String(Number(value) + 1);
  else if (value === 'true' || value === 'false') node[last] = String(value !== 'true');
  else if (typeof value === 'string') node[last] = `${value}-alt`;
  else if (typeof value === 'number') node[last] = value + 1;
  else if (typeof value === 'boolean') node[last] = !value;
  else return undefined;
  return copy;
}

type Location = (string | number)[];

export function flattenJson(value: unknown, prefix: Location, out: Map<string, unknown>): void {
  // An empty container is a leaf: `{}` is a value (S3's EventBridge switch).
  if (Array.isArray(value) && value.length > 0) {
    value.forEach((v, i) => flattenJson(v, [...prefix, i], out));
  } else if (value !== null && typeof value === 'object' && Object.keys(value).length > 0) {
    for (const [k, v] of Object.entries(value)) flattenJson(v, [...prefix, k], out);
  } else if (value !== null && typeof value === 'object') {
    out.set(JSON.stringify(prefix), Array.isArray(value) ? '[]' : '{}');
  } else {
    out.set(JSON.stringify(prefix), value);
  }
}

function embeddedJson(value: unknown): unknown {
  if (typeof value !== 'string' || !/^\s*[{[]/.test(value)) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function changedLocations(a: Map<string, unknown>, b: Map<string, unknown>): Location[] {
  const changed: Location[] = [];
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const [va, vb] = [a.get(key), b.get(key)];
    if (va === vb) continue;
    const loc = JSON.parse(key) as Location;
    const [ja, jb] = [embeddedJson(va), embeddedJson(vb)];
    if (ja !== undefined && jb !== undefined) {
      const [fa, fb] = [new Map<string, unknown>(), new Map<string, unknown>()];
      flattenJson(ja, loc, fa);
      flattenJson(jb, loc, fb);
      changed.push(...changedLocations(fa, fb));
    } else {
      changed.push(loc);
    }
  }
  return changed;
}

function entryKeys(member: string): string[] {
  const m = /^(.*)(Value|value)$/.exec(member);
  if (!m) return [];
  const base = m[1]!;
  const keys = [`${base}Key`, `${base}Name`, `${base}key`, `${base}name`];
  return base === '' ? [...keys, 'path'] : keys;
}

type Chain = string[];

function chainsAt(loc: Location, flat: Map<string, unknown>): Chain[] {
  const members = loc.filter((s): s is string => typeof s === 'string');
  const chains: Chain[] = [members];
  let at = loc.length - 1;
  while (at >= 0 && typeof loc[at] === 'number') at--;
  for (const sibling of entryKeys(at >= 0 ? (loc[at] as string) : '')) {
    const v = flat.get(JSON.stringify([...loc.slice(0, at), sibling, ...loc.slice(at + 1)]));
    if (typeof v !== 'string') continue;
    const parents = members.slice(0, -1);
    const segs = v.split('/');
    chains.push([...parents, v], ...segs.map((_, i) => [...parents, segs.slice(i).join('')]));
  }
  return chains;
}

export type { CommandRoot } from './sdk-wire-call-roots.js';

function landingChains(
  from: readonly string[],
  to: readonly string[],
  roots: Readonly<Record<string, CommandRoot>> = {},
  repeated?: Set<string>
): Chain[] {
  const byCommand = (lines: readonly string[]) => {
    const m = new Map<string, unknown[]>();
    for (const line of lines) {
      const [command, input] = JSON.parse(line) as [string, Record<string, unknown>];
      const which = roots[command];
      const root = which === undefined ? command : `${command}:${which(input)}`;
      m.set(root, [...(m.get(root) ?? []), input]);
    }
    for (const [root, calls] of m) {
      if (calls.length > 1) repeated?.add(root);
    }
    return m;
  };
  const [a, b] = [byCommand(from), byCommand(to)];
  const chains = new Map<string, Chain>();
  for (const command of new Set([...a.keys(), ...b.keys()])) {
    const [la, lb] = [a.get(command) ?? [], b.get(command) ?? []];
    for (let i = 0; i < Math.max(la.length, lb.length); i++) {
      const [fa, fb] = [new Map<string, unknown>(), new Map<string, unknown>()];
      if (i < la.length) flattenJson(la[i], [], fa);
      if (i < lb.length) flattenJson(lb[i], [], fb);
      for (const loc of changedLocations(fa, fb)) {
        for (const c of chainsAt(loc, fb.has(JSON.stringify(loc)) ? fb : fa)) {
          const rooted = [command, ...c];
          chains.set(rooted.join('.'), rooted);
        }
      }
    }
  }
  return [...chains.values()];
}

const memberKey = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');

const WRAPPERS = new Set(['items', 'item', 'member', 'values', 'entry', 'value']);

function memberAt(landed: Chain, name: string, dotted = false): number {
  // Only a rename is split on dots: a CFn map key may carry them (`spark.a`).
  const segs = (dotted ? name.split('.') : [name]).map(memberKey);
  for (let j = landed.length - 1; j >= 0; j--) {
    const k = memberKey(landed[j]!);
    if (k === segs[segs.length - 1]) {
      const first = j - segs.length + 1;
      if (first < 0) return -1;
      return segs.every((seg, i) => memberKey(landed[first + i]!) === seg) ? first : -1;
    }
    if (!WRAPPERS.has(k)) return -1;
  }
  return -1;
}

function expectedChains(bag: Bag, alt: Bag, path: Path): Chain[] {
  const chain = path.filter((s): s is string => typeof s === 'string');
  if (chain.length === 0) return [];
  if (typeof path[path.length - 1] !== 'string') return [chain];
  const leaf = chain[chain.length - 1]!;
  const parents = chain.slice(0, -1);
  const parent = parentOf(bag, path);
  const keyed = entryKeys(leaf)
    .map((s) => parent[s])
    .filter((v): v is string => typeof v === 'string');
  if (keyed.length > 0) return keyed.map((k) => [...parents, k]);
  const chains = [chain];
  if (/^(key|name)$/i.test(leaf)) {
    for (const v of [parent[leaf], parentOf(alt, path)[leaf]]) {
      if (typeof v === 'string') chains.push([...parents, v]);
    }
  }
  return chains;
}

const renameKey = (path: Path): string =>
  path.filter((s) => typeof s === 'string').join('.');

function levelAt(landed: Chain, pos: number, name: string): number {
  const segs = name.split('.').map(memberKey);
  let k = pos - 1;
  while (k >= 0 && WRAPPERS.has(memberKey(landed[k]!)) && memberKey(landed[k]!) !== segs.at(-1)) {
    k--;
  }
  const first = k - segs.length + 1;
  if (k < 0 || first < 0) return -1;
  return segs.every((seg, i) => memberKey(landed[first + i]!) === seg) ? first : -1;
}

function chainNeeds(
  e: Chain,
  landed: Chain,
  leaf: [string, string | undefined],
  containers: Readonly<Record<string, readonly string[]>>
): string[] | undefined {
  const j = memberAt(landed, leaf[0], leaf[1] !== undefined);
  if (j < 0) return undefined;
  const needed = leaf[1] === undefined ? [] : [leaf[1]];
  let pos = j;
  for (let i = e.length - 2; i >= 0; i--) {
    const prefix = e.slice(0, i + 1).join('.');
    const own = memberKey(e[i]!);
    let k = pos - 1;
    while (k >= 0 && WRAPPERS.has(memberKey(landed[k]!)) && memberKey(landed[k]!) !== own) k--;
    if (k >= 0 && memberKey(landed[k]!) === own) {
      pos = k;
      continue;
    }
    const renamed = (containers[prefix] ?? [])
      .map((r) => [r, levelAt(landed, pos, r)] as const)
      .find(([, at]) => at >= 0);
    if (renamed !== undefined) {
      needed.push(`${prefix}=>${renamed[0]}`);
      pos = renamed[1];
      if (pos === 0) return needed;
    } else {
      return undefined;
    }
  }
  return needed;
}

function wrongMember(
  path: Path,
  expected: Chain[],
  landed: Chain[],
  renames: TypeRenames,
  used: Set<string>
): string | undefined {
  if (expected.length === 0) return undefined;
  const key = renameKey(path);
  const matches: string[][] = [];
  for (const e of expected) {
    const leaves: [string, string | undefined][] = [
      [e[e.length - 1]!, undefined],
      ...(renames.members?.[key] ?? []).map((r): [string, string] => [r, `${key}->${r}`]),
    ];
    for (const l of landed) {
      for (const leaf of leaves) {
        const needed = chainNeeds(e, l, leaf, renames.containers ?? {});
        if (needed !== undefined) matches.push(needed);
      }
    }
  }
  if (matches.some((m) => m.length === 0)) return undefined;
  if (matches.length > 0) {
    const fewest = Math.min(...matches.map((m) => m.length));
    for (const m of matches.filter((x) => x.length === fewest)) for (const r of m) used.add(r);
    return undefined;
  }
  if (renames.transformed?.[key] !== undefined && landed.length > 0) {
    used.add(`${key}~`);
    return undefined;
  }
  return landed.length === 0 ? '(nothing)' : landed.map((l) => l.join('.')).join(',');
}

export function traceLanding(
  bag: Bag,
  alt: Bag,
  path: Path,
  from: readonly string[],
  to: readonly string[],
  renames: TypeRenames = {},
  roots: Readonly<Record<string, CommandRoot>> = {},
  repeated?: Set<string>
): { wrong: string | undefined; used: Set<string> } {
  const used = new Set<string>();
  const wrong = wrongMember(
    path,
    expectedChains(bag, alt, path),
    landingChains(from, to, roots, repeated),
    renames,
    used
  );
  return { wrong, used };
}

export type Outcome = { threw: false; wire: string } | { threw: true; message: string };

/** Kept beside the outcome, not on it: suites compare outcomes whole. */
const inputsOf = new WeakMap<Outcome, string[]>();

export function inputsOfOutcome(outcome: Outcome): readonly string[] {
  return inputsOf.get(outcome) ?? [];
}

/** `Command member.path[]` of every empty list an outcome sent. */
function emptyListsOn(outcome: Outcome): Set<string> {
  const found = new Set<string>();
  const walk = (command: string, value: unknown, at: string): void => {
    if (Array.isArray(value)) {
      if (value.length === 0) found.add(`${command} ${at}`);
      for (const entry of value) walk(command, entry, `${at}[]`);
    } else if (value !== null && typeof value === 'object') {
      for (const [key, member] of Object.entries(value)) {
        walk(command, member, at === '' ? key : `${at}.${key}`);
      }
    }
  };
  for (const line of inputsOfOutcome(outcome)) {
    const [command, input] = JSON.parse(line) as [string, unknown];
    walk(command, input, '');
  }
  return found;
}

const errorsOf = new WeakMap<Outcome, unknown>();

function isCrash(error: unknown): boolean {
  for (let e = error, depth = 0; e instanceof Error && depth < 10; depth++) {
    if (e instanceof TypeError || e instanceof RangeError || e instanceof ReferenceError) {
      return true;
    }
    e = e.cause;
  }
  return false;
}

export async function record(run: () => Promise<unknown>): Promise<Outcome> {
  wire.length = 0;
  calls.length = 0;
  sends.count = 0;
  sends.reads = 0;
  inputs.length = 0;
  try {
    await run();
  } catch (error) {
    const thrown: Outcome = { threw: true, message: (error as Error).message };
    errorsOf.set(thrown, error);
    return thrown;
  }
  const outcome: Outcome = { threw: false, wire: wire.join('\n') };
  inputsOf.set(outcome, [...inputs]);
  return outcome;
}

export interface ProbeCase {
  resourceType: string;
  provider: () => ResourceProvider;
  physicalId: string;
  createOnly: ReadonlySet<string>;
  bag: Bag;
  variants?: Record<string, unknown>;
  arm?: (physicalId: string, bag: Bag) => void;
  updateContext?: UpdateContext;
  renames?: TypeRenames;
  roots?: Readonly<Record<string, CommandRoot>>;
}

export interface ProbeResult {
  silent: string[];
  removalThrows: string[];
  messages: Record<string, string>;
  wrongMembers: Record<string, string>;
  usedRenames: Set<string>;
  repeated: Set<string>;
  removalResets: string[];
  nestedRemovals: string[];
  nestedEmptySends: string[];
  combinedRemovals: Record<string, string[]>;
  refuseCreateMismatches: Record<string, string>;
}

/**
 * Replacement deletes the old resource before create(), so refusals before the first write must
 * also come from refuseCreate*, same message.
 */
export async function refuseCreateMismatch(
  p: ResourceProvider,
  resourceType: string,
  bag: Bag,
  outcome: Outcome,
  crashExempt = false,
  context?: CreateContext,
  rearm?: () => void
): Promise<string | undefined> {
  const createSends = sends.count;
  const createReads = sends.reads;
  const createCalls = [...calls];
  const preflight = outcome.threw && createSends === 0;
  const afterReads =
    outcome.threw &&
    createSends > 0 &&
    createReads === createSends &&
    outcome.message !== ABORTED_AT_FIRST_CALL;
  const crashed = outcome.threw && isCrash(errorsOf.get(outcome));
  let refused: string | undefined;
  if (p.refuseCreate) {
    calls.length = 0;
    sends.count = 0;
    sends.reads = 0;
    try {
      const result: unknown = p.refuseCreate('L', resourceType, structuredClone(bag), context);
      if (typeof (result as { then?: unknown } | undefined)?.then === 'function') {
        return 'refuseCreate returned a promise: the replacement arms do not await it';
      }
    } catch (error) {
      refused = (error as Error).message;
    }
    if (sends.count > 0) return `refuseCreate made ${sends.count} AWS call(s): ${calls.join(', ')}`;
  }
  let hookRefused: string | undefined;
  if (p.refuseCreateAfterReads && refused === undefined) {
    rearm?.();
    calls.length = 0;
    sends.count = 0;
    sends.reads = 0;
    const outer = abortOnCall;
    abortOnCall = true;
    try {
      await p.refuseCreateAfterReads('L', resourceType, structuredClone(bag), context);
    } catch (error) {
      hookRefused = (error as Error).message;
    } finally {
      abortOnCall = outer;
    }
    if (sends.count > sends.reads) {
      return `refuseCreateAfterReads made a write call: ${calls.join(', ')}`;
    }
  }
  const theirs = (side: string, threw: string | undefined, implemented: boolean): string =>
    !implemented
      ? `${side} is not implemented`
      : threw === undefined
        ? `${side} did not throw`
        : `${side} threw ${JSON.stringify(threw)}`;
  if (preflight) {
    const createMessage = (outcome as { message: string }).message;
    if (refused === createMessage) return undefined;
    if (refused === undefined && hookRefused === createMessage) return undefined;
    if (crashed && crashExempt) return undefined;
    const kind = crashed ? 'crashed' : 'refused';
    return (
      `create() ${kind} before any AWS call (${JSON.stringify(createMessage)}); ` +
      theirs('refuseCreate', refused, p.refuseCreate !== undefined)
    );
  }
  if (refused !== undefined) {
    return `refuseCreate threw ${JSON.stringify(refused)} where create() did not refuse before its first AWS call`;
  }
  if (afterReads) {
    const createMessage = (outcome as { message: string }).message;
    if (hookRefused === createMessage) return undefined;
    if (crashed && crashExempt) return undefined;
    const kind = crashed ? 'crashed' : 'refused';
    return (
      `create() ${kind} after ${createReads} read(s) and before any write ` +
      `(${JSON.stringify(createMessage)}; ${createCalls.join(', ')}); ` +
      theirs('refuseCreateAfterReads', hookRefused, p.refuseCreateAfterReads !== undefined)
    );
  }
  if (hookRefused !== undefined) {
    return `refuseCreateAfterReads threw ${JSON.stringify(hookRefused)} where create() did not refuse before its first write`;
  }
  return undefined;
}

export function armFor(c: Pick<ProbeCase, 'arm' | 'physicalId'>, bag: Bag): void {
  if (c.arm) c.arm(c.physicalId, bag);
  else setOutputOverrides(undefined);
}

// Vary only one argument per comparison: an update() that re-sends every desired attribute would
// mask the side under test.
export async function probe(c: ProbeCase): Promise<ProbeResult> {
  const p = c.provider();
  // On update the fake reads answer the PREVIOUS bag, so providers that plan against AWS see the
  // same difference.
  const create = (bag: Bag) => () => {
    armFor(c, {});
    return p.create('L', c.resourceType, structuredClone(bag));
  };
  const update = (next: Bag, prev: Bag) => () => {
    armFor(c, prev);
    return p.update(
      'L',
      c.physicalId,
      c.resourceType,
      structuredClone(next),
      structuredClone(prev),
      c.updateContext
    );
  };

  const refuseCreateMismatches: Record<string, string> = {};
  const recordCreate = async (label: string, bag: Bag): Promise<Outcome> => {
    const outcome = await record(create(bag));
    const crashExempt = label.startsWith('create-malformed:');
    const rearm = (): void => armFor(c, {});
    const mismatch = await refuseCreateMismatch(
      p,
      c.resourceType,
      bag,
      outcome,
      crashExempt,
      undefined,
      rearm
    );
    if (mismatch !== undefined) refuseCreateMismatches[label] = mismatch;
    const outer = abortOnCall;
    abortOnCall = true;
    try {
      const replayed = await record(() => {
        armFor(c, {});
        return p.create('L', c.resourceType, structuredClone(bag), REPLAY_CONTEXT);
      });
      const replayMismatch = await refuseCreateMismatch(
        p,
        c.resourceType,
        bag,
        replayed,
        crashExempt,
        REPLAY_CONTEXT,
        rearm
      );
      if (replayMismatch !== undefined) refuseCreateMismatches[`replay:${label}`] = replayMismatch;
    } finally {
      abortOnCall = outer;
    }
    return outcome;
  };
  const full = await recordCreate('create:', c.bag);
  const settled = await record(update(c.bag, c.bag));
  expect(full).toMatchObject({ threw: false });
  expect(settled).toMatchObject({ threw: false });
  expect(await record(create(c.bag)), 'create is not deterministic').toEqual(full);
  expect(await record(update(c.bag, c.bag)), 'update is not deterministic').toEqual(settled);
  const fullWire = (full as { wire: string }).wire;
  const fixture = fixtureOf(c.resourceType);
  const enums = fixture.propertyEnums ?? {};

  const silent: string[] = [];
  const removalThrows: string[] = [];
  const messages: Record<string, string> = {};
  const wrongMembers: Record<string, string> = {};
  const usedRenames = new Set<string>();
  const repeated = new Set<string>();
  const removalResets: string[] = [];
  const memberResets: Path[] = [];
  const nestedRemovals: string[] = [];
  const nestedEmptySends: string[] = [];
  const trace = (label: string, path: Path, alt: Bag, from: Outcome, to: Outcome): void => {
    const { wrong, used } = traceLanding(
      c.bag,
      alt,
      path,
      inputsOf.get(from) ?? [],
      inputsOf.get(to) ?? [],
      c.renames,
      c.roots,
      repeated
    );
    for (const r of used) usedRenames.add(r);
    if (wrong !== undefined) wrongMembers[label] = wrong;
  };
  const compare = (direction: string, label: string, a: Outcome, b: Outcome): boolean => {
    if (a.threw || b.threw) {
      removalThrows.push(`${direction}:${label}`);
      messages[`${direction}:${label}`] = a.threw ? a.message : (b as { message: string }).message;
      return true;
    }
    if (a.wire === b.wire) silent.push(`${direction}:${label}`);
    return false;
  };

  for (const path of paths(c.bag)) {
    const label = path.join('.');
    const reduced = without(c.bag, path);
    abortOnCall = true;
    try {
      await recordCreate(`create-malformed:${label}`, malformed(c.bag, path));
    } finally {
      abortOnCall = false;
    }
    const createThrew = compare(
      'create',
      label,
      await recordCreate(`create:${label}`, reduced),
      full
    );
    const replaces = touchesCreateOnly(c.createOnly, path, c.bag);
    let updateThrew = false;
    if (!replaces) {
      updateThrew =
        compare(
          'update-add',
          label,
          await record(update(c.bag, reduced)),
          await record(update(reduced, reduced))
        ) || updateThrew;
      const removed = await record(update(reduced, c.bag));
      const kept = await record(update(reduced, reduced));
      const removeThrew = compare('update-remove', label, removed, kept);
      updateThrew = removeThrew || updateThrew;
      if (!removed.threw && !kept.threw && path.length === 1 && removed.wire !== kept.wire) {
        removalResets.push(label);
      }
      if (
        !removed.threw &&
        !kept.threw &&
        removed.wire !== kept.wire &&
        (path.length === 1 || nestedRemovalMember(path, fixture) !== undefined)
      ) {
        memberResets.push(path);
      }
      const member = nestedRemovalMember(path, fixture);
      if (!removed.threw && !kept.threw && member !== undefined) {
        if (!isCfnRequiredMember(c.resourceType, path)) nestedRemovals.push(member);
        const sends = emptySendsOfRemoval(
          String(path[path.length - 1]),
          inputsOfOutcome(removed),
          inputsOfOutcome(kept)
        );
        for (const send of sends) nestedEmptySends.push(`${label} ${send}`);
      }
    }
    const isLeaf = paths(parentOf(c.bag, [...path, ''])).length === 0;
    const leaf = parentOf(c.bag, path)[path[path.length - 1]!];
    // Vary on update even if removal is seen: a setter skipped while next equals prev passes
    // removal probes whatever value it sends.
    const scalar = isLeaf && leaf !== null && typeof leaf !== 'object';
    const varyOnUpdate = updateThrew || (scalar && !replaces);
    const varyOnCreate = createThrew || scalar;
    if (!varyOnCreate && !varyOnUpdate) continue;
    if (!isLeaf) continue;
    const alt = varied(
      c.bag,
      path,
      c.variants && label in c.variants ? { value: c.variants[label] } : undefined,
      enums[schemaKey(path)]
    );
    if (varyOnCreate) {
      const altOutcome =
        alt === undefined ? undefined : await recordCreate(`create-vary:${label}`, alt);
      if (altOutcome === undefined || altOutcome.threw || altOutcome.wire === fullWire) {
        silent.push(`create-vary:${label}`);
      } else {
        trace(`create-vary:${label}`, path, alt!, full, altOutcome);
      }
    }
    if (varyOnUpdate) {
      const base = without(c.bag, path.length > 1 ? path.slice(0, -1) : path);
      const before = await record(update(c.bag, base));
      const after = alt === undefined ? undefined : await record(update(alt, base));
      if (before.threw || after === undefined || after.threw || after.wire === before.wire) {
        silent.push(`update-vary:${label}`);
      } else {
        trace(`update-vary:${label}`, path, alt!, before, after);
      }
    }
  }
  return {
    silent,
    removalThrows,
    messages,
    wrongMembers,
    usedRenames,
    repeated,
    removalResets,
    nestedRemovals,
    nestedEmptySends,
    combinedRemovals: await combinedRemovalsOf(c, memberResets, update),
    refuseCreateMismatches,
  };
}

export function combinedPartners(
  c: Pick<ProbeCase, 'bag' | 'createOnly'>,
  b: Path,
  topRequired: ReadonlySet<string>,
  nestedRequired: Readonly<Record<string, readonly string[]>>
): Path[][] {
  const singles: Path[][] = [];
  let ownStruct: Path[] = [];
  for (let depth = b.length - 1; depth >= 0; depth--) {
    const struct = b.slice(0, depth);
    let node: unknown = c.bag;
    for (const seg of struct) node = (node as Record<string | number, unknown>)[seg];
    if (node === null || typeof node !== 'object' || Array.isArray(node)) continue;
    const schemaPath = struct.filter((seg) => typeof seg === 'string').join('.');
    const required = new Set(depth === 0 ? topRequired : (nestedRequired[schemaPath] ?? []));
    const members = Object.keys(node)
      .filter((k) => k !== b[depth] && !required.has(k))
      .map((k) => [...struct, k])
      .filter((a) => !touchesCreateOnly(c.createOnly, a, c.bag));
    if (depth === b.length - 1) ownStruct = members;
    singles.push(...members.map((a) => [a]));
  }
  return ownStruct.length >= 2 ? [...singles, ownStruct] : singles;
}

function mergeMost(flagged: Record<string, string[]>, key: string, units: readonly string[]): void {
  const most = new Map<string, number>();
  for (const list of [flagged[key] ?? [], units]) {
    const n = new Map<string, number>();
    for (const u of list) n.set(u, (n.get(u) ?? 0) + 1);
    for (const [u, k] of n) most.set(u, Math.max(k, most.get(u) ?? 0));
  }
  flagged[key] = [...most].flatMap(([u, n]) => Array<string>(n).fill(u));
}

async function combinedRemovalsOf(
  c: ProbeCase,
  resets: readonly Path[],
  update: (next: Bag, prev: Bag) => () => Promise<unknown>
): Promise<Record<string, string[]>> {
  const fixture = fixtureOf(c.resourceType);
  const enums = fixture.propertyEnums ?? {};
  const required = new Set(fixture.definitionRequired?.['#top'] ?? []);
  const variedAt = (bag: Bag, at: Path): Bag =>
    paths(bag)
      .filter((p) => p.length >= at.length && at.every((seg, i) => p[i] === seg))
      .reduce((out, p) => {
        const label = p.join('.');
        const variant = c.variants && label in c.variants ? { value: c.variants[label] } : undefined;
        return varied(out, p, variant, enums[schemaKey(p)]) ?? out;
      }, bag);
  const run = async (next: Bag, prev: Bag) => {
    let replaced = false;
    const outcome = await record(async () => {
      const result = (await update(next, prev)()) as { wasReplaced?: boolean } | undefined;
      replaced = result?.wasReplaced === true;
    });
    return { outcome, replaced };
  };
  const flagged: Record<string, string[]> = {};
  for (const b of resets) {
    const withoutB = without(c.bag, b);
    const soloRemoved = await run(withoutB, c.bag);
    const soloKept = await run(withoutB, withoutB);
    if (soloRemoved.outcome.threw || soloKept.outcome.threw) continue;
    const shared = (p: Path): number => {
      let n = 0;
      while (n < p.length && n < b.length && p[n] === b[n]) n++;
      return n;
    };
    const unrelated: string[][] = [];
    for (const p of paths(withoutB).sort((x, y) => shared(y) - shared(x))) {
      if (unrelated.length === 2) break;
      if (touchesCreateOnly(c.createOnly, p, withoutB)) continue;
      const alt = varied(withoutB, p, undefined, enums[schemaKey(p)]);
      if (alt === undefined) continue;
      const other = await run(withoutB, alt);
      if (!other.outcome.threw) unrelated.push([...inputsOfOutcome(other.outcome)]);
    }
    const bLabel = b.filter((seg) => typeof seg === 'string').join('.');
    const wireNames = [
      String(b[b.length - 1]),
      ...(c.renames?.members?.[bLabel] ?? []).map((n) => n.split('.').pop()!),
      ...(c.renames?.containers?.[bLabel] ?? []).map((n) => n.split('.').pop()!),
    ].map(memberKey);
    const sendsB =
      Object.hasOwn(c.renames?.transformed ?? {}, bLabel) ||
      Object.hasOwn(c.renames?.containers ?? {}, bLabel) ||
      wireNames.some((n) => sendsMemberNamed(inputsOfOutcome(soloRemoved.outcome), n));
    const ownStructOnly =
      !sendsB &&
      unrelated.length === 2 &&
      sendsNoResetOfItsOwn(inputsOfOutcome(soloRemoved.outcome), unrelated);
    for (const group of combinedPartners(c, b, required, fixture.nestedRequired ?? {})) {
      if (ownStructOnly && group[0]!.length !== b.length) continue;
      const neither = group.reduce((bag, a) => without(bag, a), withoutB);
      const aVaried = group.reduce((bag, a) => variedAt(bag, a), c.bag);
      const soloVaried = await run(without(aVaried, b), aVaried);
      const combinedRemoved = await run(neither, c.bag);
      const combinedKept = await run(neither, withoutB);
      if (combinedRemoved.replaced || combinedRemoved.outcome.threw || combinedKept.outcome.threw) {
        continue;
      }
      const runs: CombinedRuns = {
        soloRemoved: inputsOfOutcome(soloRemoved.outcome),
        soloKept: inputsOfOutcome(soloKept.outcome),
        soloVaried: inputsOfOutcome((soloVaried.outcome.threw ? soloRemoved : soloVaried).outcome),
        combinedRemoved: inputsOfOutcome(combinedRemoved.outcome),
        combinedKept: inputsOfOutcome(combinedKept.outcome),
        combinedBag: neither,
        b,
        bWireNames: wireNames,
        a: group,
      };
      let skipped = skippedResetUnits(runs);
      if (skipped.length > 0) {
        const withoutA = group.reduce((bag, a) => without(bag, a), c.bag);
        const alone = await run(neither, withoutA);
        if (!alone.outcome.threw) {
          skipped = skippedResetUnits({ ...runs, soloWithoutA: inputsOfOutcome(alone.outcome) });
        }
      }
      if (skipped.length > 0) mergeMost(flagged, combinedRemovalKey(group, b), skipped);
    }
  }
  return flagged;
}

export interface Throw {
  why: string;
  says: RegExp;
}

export interface BagCase {
  name: string;
  bag: Bag;
  variants?: Record<string, unknown>;
  arm?: (physicalId: string, bag: Bag) => void;
  expectedSilent?: Record<string, string>;
  expectedRemovalThrows?: Record<string, Throw>;
}

export interface TypeCase {
  resourceType: string;
  provider: () => ResourceProvider;
  physicalId: string;
  createOnly: ReadonlySet<string>;
  arm?: (physicalId: string, bag: Bag) => void;
  updateContext?: UpdateContext;
  wholeFromNext?: { keys: (key: string) => boolean; reason: string };
  exempt: Record<string, string>;
  nestedExempt?: Record<string, string>;
  schemaExempt?: Record<string, string>;
  targets: { path: Path; command: string; names: string; notNames: string; where?: string }[];
  bags: BagCase[];
  noProperties?: {
    reason: string;
    calls: { create: string[]; update: string[] };
    createdId: string | RegExp;
  };
}

interface SchemaFixture {
  createOnlyPropertyPaths: string[][];
  nestedPropertyPaths?: Record<string, string[]>;
  propertyTypes?: Record<string, string>;
  propertyEnums?: Record<string, unknown[]>;
  /** `#top` holds the top level's required members. */
  definitionRequired?: Record<string, string[]>;
  nestedRequired?: Record<string, string[]>;
}

function fixtureOf(resourceType: string): SchemaFixture {
  const file = new URL(
    `../../fixtures/cfn-schemas/${resourceType.replaceAll('::', '-')}.json`,
    import.meta.url
  );
  return JSON.parse(readFileSync(file, 'utf8')) as SchemaFixture;
}

export function createOnlyOf(resourceType: string): ReadonlySet<string> {
  return new Set(fixtureOf(resourceType).createOnlyPropertyPaths.map((p) => p.join('.')));
}

function nestedPathsOf(resourceType: string): Record<string, string[]> {
  return fixtureOf(resourceType).nestedPropertyPaths ?? {};
}

export function schemaKey(path: Path): string {
  return path.map((seg, i) => (typeof seg === 'number' ? '[]' : i === 0 ? seg : `.${seg}`)).join('');
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function schemaMismatch(fixture: SchemaFixture, path: Path, value: unknown): string | undefined {
  const key = schemaKey(path);
  const types = fixture.propertyTypes?.[key]?.split('|');
  const type = jsonTypeOf(value);
  if (types && !types.includes(type) && !(type === 'integer' && types.includes('number'))) {
    return `${type} where ${key} admits ${types.join(' | ')}`;
  }
  const members = fixture.propertyEnums?.[key];
  if (members && (value === null || typeof value !== 'object')) {
    const spelled = JSON.stringify(value);
    if (!members.some((m) => JSON.stringify(m) === spelled)) {
      return `${spelled} is not one of ${key}'s ${JSON.stringify(members)}`;
    }
  }
  return undefined;
}

export function schemaMismatchesOf(
  resourceType: string,
  bags: readonly Pick<BagCase, 'bag' | 'variants'>[]
): Record<string, string> {
  const fixture = fixtureOf(resourceType);
  const out: Record<string, string> = {};
  for (const b of bags) {
    for (const path of paths(b.bag)) {
      const why = schemaMismatch(fixture, path, parentOf(b.bag, path)[path[path.length - 1]!]);
      if (why !== undefined) out[path.join('.')] = why;
    }
    for (const [label, value] of Object.entries(b.variants ?? {})) {
      const why = schemaMismatch(fixture, label.split('.').map((s) => (/^\d+$/.test(s) ? Number(s) : s)), value);
      if (why !== undefined) out[`${label} variant`] = why;
    }
  }
  return out;
}

/**
 * Must equal `WIRE_MISSING_NESTED` in scripts/diagnose-schema-refresh.mjs, which greps its log for
 * it.
 */
export const WIRE_MISSING_NESTED = 'sdk-wire-coverage: MISSING nested paths on';

export const TAGS_REFUSED: Throw = {
  why: 'a Tags entry without its Key or Value is refused before any call (go-to-k/cdkd#3994)',
  says: /is not a list of tags/,
};

export const TAG_THROWS = (directions: string[], count: number): Record<string, Throw> =>
  Object.fromEntries(
    directions.flatMap((d) =>
      Array.from({ length: count }, (_, i) => [
        [`${d}:Tags.${i}.Key`, TAGS_REFUSED],
        [`${d}:Tags.${i}.Value`, TAGS_REFUSED],
      ]).flat()
    )
  );

export const DECLARED_DEFAULT = 'the declared value is what an unset member reads as';

export function describeWireCases(cases: TypeCase[]): void {
  describe.each(cases)('$resourceType', (t) => {
    const renames = MEMBER_RENAMES[t.resourceType] ?? {};
    const callRoots = CALL_ROOTS[t.resourceType] ?? {};
    const usedRenames = new Set<string>();
    const repeatedSeen = new Set<string>();
    const resetsSeen = new Set<string>();
    const nestedSeen = new Set<string>();
    const emptySeen = new Set<string>();
    const combinedSeen = new Map<string, Map<string, number>>();
    const unwiredSeen = new Set<string>();
    let bagsProbed = 0;
    it('its bags carry every handledProperties entry not exempted', () => {
      const handled = [...(t.provider().handledProperties?.get(t.resourceType) ?? [])].sort();
      if (t.noProperties) {
        expect(t.noProperties.reason).not.toBe('');
        expect(t.provider().handledProperties?.has(t.resourceType)).toBe(true);
        expect({ handled, bags: t.bags, exempt: t.exempt, targets: t.targets }).toEqual({
          handled: [],
          bags: [],
          exempt: {},
          targets: [],
        });
        return;
      }
      expect(handled.length).toBeGreaterThan(0);
      const carried = new Set(t.bags.flatMap((b) => Object.keys(b.bag)));
      for (const key of carried) expect(handled).toContain(key);
      for (const key of Object.keys(t.exempt)) expect(carried.has(key)).toBe(false);
      expect([...carried, ...Object.keys(t.exempt)].sort()).toEqual(handled);
    });

    it('its bags carry every nested path the schema lists under a carried top-level', () => {
      const nested = nestedPathsOf(t.resourceType);
      const exempt: Record<string, string> = {
        ...Object.fromEntries(
          (SDK_UNMODELLED_NESTED_PATHS[t.resourceType] ?? []).map((p) => [
            p,
            'routed through Cloud Control (sdk-unmodelled-nested-paths.ts)',
          ])
        ),
        ...t.nestedExempt,
      };
      const missing: string[] = [];
      for (const [top, schemaPaths] of Object.entries(nested)) {
        const carriers = t.bags.filter((b) => top in b.bag).map((b) => b.bag[top]);
        if (carriers.length === 0) continue;
        const seen = new Set(
          carriers.flatMap((v) =>
            paths(v).map((p) => p.filter((seg) => typeof seg === 'string').join('.'))
          )
        );
        for (const path of schemaPaths) {
          const label = `${top}.${path}`;
          if (label in exempt) {
            expect(seen.has(path), label).toBe(false);
          } else if (!seen.has(path)) {
            missing.push(label);
          }
        }
      }
      // Schema-refresh diagnosis parses this message (`parseWireMissingNested`): one line, the
      // type, then the paths.
      expect(
        missing,
        `${WIRE_MISSING_NESTED} ${t.resourceType} [${missing.join(' ')}]`
      ).toEqual([]);
      for (const label of Object.keys(exempt)) {
        const [top, ...rest] = label.split('.');
        expect(nested[top!] ?? [], label).toContain(rest.join('.'));
      }
    });

    it('its bags carry only values of the types and enum members the schema admits', () => {
      const mismatches = schemaMismatchesOf(t.resourceType, t.bags);
      expect(Object.keys(mismatches).sort(), JSON.stringify(mismatches, null, 2)).toEqual(
        Object.keys(t.schemaExempt ?? {}).sort()
      );
    });

    if (t.noProperties) {
      const expected = t.noProperties.calls;
      it('creates and updates with no properties, sending only the declared calls', async () => {
        const p = t.provider();
        let createdResult: unknown;
        armFor(t, {});
        const created = await record(async () => {
          createdResult = await p.create('L', t.resourceType, {});
        });
        expect(created).toMatchObject({ threw: false });
        expect([...calls], 'create').toEqual(expected.create);
        expect(
          await refuseCreateMismatch(p, t.resourceType, {}, created, false, undefined, () =>
            armFor(t, {})
          )
        ).toBeUndefined();
        const createdId = (createdResult as { physicalId: string }).physicalId;
        const want = t.noProperties!.createdId;
        if (typeof want === 'string') expect(createdId).toBe(want);
        else expect(createdId).toMatch(want);
        let updatedResult: unknown;
        armFor(t, {});
        const updated = await record(async () => {
          updatedResult = await p.update('L', t.physicalId, t.resourceType, {}, {}, t.updateContext);
        });
        expect(updated).toMatchObject({ threw: false });
        expect([...calls], 'update').toEqual(expected.update);
        expect(updatedResult).toMatchObject({ physicalId: t.physicalId, wasReplaced: false });
      });
      return;
    }

    it.each(t.bags)('delivers every path of the $name bag', async (b) => {
      const { silent, removalThrows, messages, wrongMembers, refuseCreateMismatches, ...rest } =
        await probe({
          ...t,
          bag: b.bag,
          variants: b.variants,
          arm: b.arm ?? t.arm,
          renames,
          roots: callRoots.roots,
        });
      if (Object.hasOwn(REFUSE_CREATE_UNWIRED, t.resourceType)) {
        const wired = Object.values(refuseCreateMismatches).filter(
          (m) => !m.endsWith('; refuseCreate is not implemented')
        );
        expect(wired, `${t.resourceType} implements refuseCreate: leave REFUSE_CREATE_UNWIRED`).toEqual(
          []
        );
        for (const label of Object.keys(refuseCreateMismatches)) unwiredSeen.add(label);
      } else {
        expect(
          Object.keys(refuseCreateMismatches).sort(),
          `refuseCreate disagrees with create() (refuseCreateMismatch; exemptions in ${REFUSE_CREATE_EXEMPT_FILE}): ` +
            JSON.stringify(refuseCreateMismatches, null, 2)
        ).toEqual(Object.keys(refuseCreateExemptFor(t.resourceType, b.name)).sort());
      }
      for (const r of rest.usedRenames) usedRenames.add(r);
      for (const r of rest.repeated) repeatedSeen.add(r);
      bagsProbed++;
      const ledger = REMOVAL_RESETS[t.resourceType] ?? {};
      for (const key of rest.removalResets) resetsSeen.add(key);
      for (const key of rest.nestedRemovals) nestedSeen.add(key);
      const unrecorded = rest.removalResets.filter((key) => !Object.hasOwn(ledger, key));
      expect(unrecorded, unrecordedRemovalMessage(t.resourceType, unrecorded)).toEqual([]);
      const nestedLedger = NESTED_REMOVALS[t.resourceType] ?? {};
      const unrecordedNested = [...new Set(rest.nestedRemovals)].filter(
        (key) => !Object.hasOwn(nestedLedger, key)
      );
      expect(
        unrecordedNested,
        unrecordedNestedRemovalMessage(t.resourceType, unrecordedNested)
      ).toEqual([]);
      const emptyLedger = NESTED_EMPTY_SENDS[t.resourceType] ?? {};
      for (const s of rest.nestedEmptySends) emptySeen.add(s);
      const unrecordedEmpty = rest.nestedEmptySends.filter((s) => !Object.hasOwn(emptyLedger, s));
      expect(unrecordedEmpty, unrecordedNestedEmptyMessage(t.resourceType, unrecordedEmpty)).toEqual(
        []
      );
      noteCombinedRemovals(combinedSeen, rest.combinedRemovals);
      const unpinned = unpinnedCombinedRemovals(t.resourceType, rest.combinedRemovals);
      expect(
        Object.keys(unpinned),
        unrecordedCombinedRemovalMessage(t.resourceType, unpinned)
      ).toEqual([]);
      expect(wrongMembers, 'landed in another member; see sdk-wire-member-renames.ts').toEqual({});
      const byDesign = t.wholeFromNext;
      const wholeFromNext = byDesign
        ? paths(b.bag)
            .filter((p) => byDesign.keys(String(p[0])) && !touchesCreateOnly(t.createOnly, p, b.bag))
            .map((p) => `update-remove:${p.join('.')}`)
            .filter((label) => !(label in (b.expectedRemovalThrows ?? {})))
        : [];
      const expectedSilent = [...new Set([...Object.keys(b.expectedSilent ?? {}), ...wholeFromNext])];
      expect(
        { silent: silent.sort(), removalThrows: removalThrows.sort() },
        JSON.stringify(messages, null, 2)
      ).toEqual({
        silent: expectedSilent.sort(),
        removalThrows: Object.keys(b.expectedRemovalThrows ?? {}).sort(),
      });
      for (const [label, expected] of Object.entries(b.expectedRemovalThrows ?? {})) {
        expect(messages[label], `${label}: ${expected.why}`).toMatch(expected.says);
      }
      // Long timeout: combined removals run three updates per member pair, slow for large bags on
      // loaded runners.
    }, 60_000);

    it('creating with one list empty sends or refuses only the lists recorded for the type', async () => {
      const sent = new Set<string>();
      const refused = new Set<string>();
      for (const { bag, arm } of t.bags) {
        const provider = t.provider();
        const createOf = (properties: Bag): Promise<Outcome> => {
          armFor({ arm: arm ?? t.arm, physicalId: t.physicalId }, {});
          return record(() => provider.create('L', t.resourceType, structuredClone(properties)));
        };
        const base = await createOf(bag);
        expect(base, `the full ${t.resourceType} bag creates`).toMatchObject({ threw: false });
        const always = emptyListsOn(base);
        for (const path of paths(bag)) {
          const key = path[path.length - 1]!;
          const value = (parentOf(bag, path) as Record<string | number, unknown>)[key];
          if (!Array.isArray(value) || value.length === 0) continue;
          const emptied = structuredClone(bag);
          (parentOf(emptied, path) as Record<string | number, unknown>)[key] = [];
          const outcome = await createOf(emptied);
          if (outcome.threw) refused.add(schemaKey(path));
          if ([...emptyListsOn(outcome)].some((send) => !always.has(send))) {
            sent.add(schemaKey(path));
          }
        }
      }
      // One bag can send what another bag makes cdkd refuse; the send is what the ledger judges.
      for (const key of sent) refused.delete(key);
      const verdicts = Object.entries(EMPTY_LIST_SENDS[t.resourceType] ?? {});
      const refusals = verdicts.filter(([, v]) => v.startsWith('cdkd-refuses')).map(([key]) => key);
      const recorded = verdicts.map(([key]) => key).filter((key) => !refusals.includes(key));
      // A new one: deploy it with CloudFormation. If that works, cdkd must not refuse it.
      expect([...refused].sort()).toEqual(refusals.sort());
      // A new row: measure that AWS takes the empty list, or add it to REFUSED_EMPTY_LISTS.
      expect([...sent].filter((key) => !recorded.includes(key)).sort()).toEqual([]);
      expect(recorded.filter((key) => !sent.has(key)).sort()).toEqual([]);
    }, 60_000);

    it.each(
      (REFUSED_EMPTY_LISTS[t.resourceType]?.createAndUpdate ?? []).flatMap((row) => [
        { row, from: 'absent' },
        // An existing index's projection cannot change.
        ...(/^(GlobalSecondary|Vector)Indexes/.test(row) ? [] : [{ row, from: 'filled' }]),
      ])
    )('an update of $row from $from to an empty list leaves it out', async ({ row, from }) => {
        const top = row.split(/[.[]/)[0]!;
        const sendsWith = async (emptied: boolean): Promise<string[]> => {
          const { bag, arm } = t.bags.find((each) => top in each.bag)!;
          const next = structuredClone(bag);
          const listed = paths(next).filter((path) => schemaKey(path) === row);
          expect(listed.length).toBeGreaterThan(0);
          for (const path of emptied ? listed : []) {
            (parentOf(next, path) as Record<string | number, unknown>)[path[path.length - 1]!] = [];
          }
          const { [top]: _added, ...absent } = structuredClone(bag);
          const previous = emptied && from === 'filled' ? structuredClone(bag) : absent;
          armFor({ arm: arm ?? t.arm, physicalId: t.physicalId }, previous);
          const outcome = await record(() =>
            t
              .provider()
              .update('L', t.physicalId, t.resourceType, next, previous, t.updateContext)
          );
          expect(outcome).toMatchObject({ threw: false });
          return inputsOfOutcome(outcome).map(String);
        };
        const leaf = row.split('.').pop()!;
        const command = (line: string): unknown => (JSON.parse(line) as unknown[])[0];
        const carrier = (await sendsWith(false)).find((line) => line.includes(`"${leaf}":[`));
        expect(carrier).toBeDefined();
        const sends = await sendsWith(true);
        // The call still goes out, or the live list would stay.
        expect(sends.map(command)).toContain(command(carrier!));
        // Neither the empty list nor the recorded one.
        expect(sends.join('\n')).not.toContain(`"${leaf}":[`);
    });

    it.each(t.targets)('removing $path sends $command naming only $names', async (target) => {
      const full = t.bags[0]!.bag;
      armFor(t, full);
      const outcome = await record(() =>
        t
          .provider()
          .update(
            'L',
            t.physicalId,
            t.resourceType,
            without(full, target.path),
            structuredClone(full),
            t.updateContext
          )
      );
      expect(outcome).toMatchObject({ threw: false });
      // REST protocols may carry the named member in the query string (DLM `UntagResource`), so it
      // counts beside the body.
      const requests = (outcome as { wire: string }).wire
        .split('\n')
        .map((line) => JSON.parse(line) as unknown[])
        .filter((entry) => entry[0] === target.command)
        .map((entry) => ({
          body: entry[entry.length - 1] as string,
          query: JSON.stringify(entry[3] ?? null),
        }))
        .filter((r) => target.where === undefined || r.body.includes(target.where));
      expect(requests).toHaveLength(1);
      const named = `${requests[0]!.query}\n${requests[0]!.body}`;
      expect(named).toContain(target.names);
      expect(named).not.toContain(target.notNames);
    });

    it('declares roots or a reason for every repeated command', (ctx) => {
      if (bagsProbed < t.bags.length) ctx.skip();
      expect([...repeatedSeen].sort()).toEqual(Object.keys(callRoots.repeated ?? {}).sort());
    });

    it('lists in the removal-reset ledger only removals that still send something', (ctx) => {
      if (bagsProbed < t.bags.length) ctx.skip();
      const rows = Object.keys(REMOVAL_RESETS[t.resourceType] ?? {});
      const stale = rows.filter((key) => !resetsSeen.has(key));
      expect(
        stale,
        `${t.resourceType}: removing these no longer makes update() send anything; ` +
          `delete their rows from ${REMOVAL_LEDGER_FILE} and lower MAX_UNMEASURED for each UNMEASURED one`
      ).toEqual([]);
    });

    it('lists in the nested-removal ledger only members a bag still removes and CloudFormation lets go', (ctx) => {
      if (bagsProbed < t.bags.length) ctx.skip();
      const rows = Object.keys(NESTED_REMOVALS[t.resourceType] ?? {});
      const stale = rows.filter((key) => !nestedSeen.has(key));
      expect(
        stale,
        `${t.resourceType}: no bag removes these any more, or CloudFormation requires them; delete ` +
          `their rows from ${NESTED_REMOVAL_LEDGER_FILE} and lower MAX_NESTED_UNMEASURED for each ` +
          'unmeasured one'
      ).toEqual([]);
    });

    it('lists in the nested-empty ledger only empty sends a nested removal still makes', (ctx) => {
      if (bagsProbed < t.bags.length) ctx.skip();
      const rows = Object.keys(NESTED_EMPTY_SENDS[t.resourceType] ?? {});
      expect(
        rows.filter((key) => !emptySeen.has(key)),
        `${t.resourceType}: no bag makes these empty sends any more; delete their rows`
      ).toEqual([]);
    });

    it('lists in the combined-removal ledger only pairs and members a bag still skips', (ctx) => {
      if (bagsProbed < t.bags.length) ctx.skip();
      expect(
        staleCombinedRemovals(t.resourceType, combinedSeen),
        `${t.resourceType}: removing these together no longer skips these members; delete them (or ` +
          `the row) from ${COMBINED_REMOVAL_LEDGER_FILE}, lowering MAX_COMBINED_UNMEASURED for each ` +
          'unmeasured row deleted'
      ).toEqual({});
    });

    it('lists as unwired for refuseCreate only a type whose create still refuses before any call', (ctx) => {
      if (bagsProbed < t.bags.length || !Object.hasOwn(REFUSE_CREATE_UNWIRED, t.resourceType)) {
        ctx.skip();
      }
      expect(unwiredSeen.size, `${t.resourceType}: leave REFUSE_CREATE_UNWIRED`).toBeGreaterThan(0);
    });

    describeRevertReadback(t);

    it('uses every accepted rename', (ctx) => {
      if (bagsProbed < t.bags.length) ctx.skip();
      const listed = [
        ...Object.entries(renames.members ?? {}).flatMap(([path, names]) =>
          names.map((n) => `${path}->${n}`)
        ),
        ...Object.entries(renames.containers ?? {}).flatMap(([path, names]) =>
          names.map((n) => `${path}=>${n}`)
        ),
        ...Object.keys(renames.transformed ?? {}).map((path) => `${path}~`),
      ];
      expect(listed.filter((r) => !usedRenames.has(r))).toEqual([]);
    });
  });
}
