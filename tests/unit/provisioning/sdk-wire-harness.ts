import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vite-plus/test';
import type { CreateContext, ResourceProvider, UpdateContext } from '../../../src/types/resource.js';
import { MEMBER_RENAMES, type TypeRenames } from './sdk-wire-member-renames.js';
import { CALL_ROOTS, type CommandRoot } from './sdk-wire-call-roots.js';
import { SDK_UNMODELLED_NESTED_PATHS } from '../../../src/provisioning/sdk-unmodelled-nested-paths.js';
import { describeRevertReadback } from './sdk-wire-revert-readback.js';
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
  nestedRemovalStruct,
  unrecordedNestedRemovalMessage,
} from './sdk-wire-nested-removals.js';
import {
  COMBINED_REMOVAL_LEDGER_FILE,
  combinedRemovalKey,
  noteCombinedRemovals,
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
 * The differential wire harness behind `sdk-wire-coverage.test.ts` (#3723).
 *
 * Real SDK clients run, so each client's schema-driven serializer drops any
 * member it does not know. A `build`-step middleware captures the serialized
 * request and answers without calling `next`, which skips signing, the network
 * and deserialization alike. The answer is generated from the operation's own
 * OUTPUT schema, so a provider reading a member gets a value of the declared
 * shape, never a guess from its name alone.
 *
 * Every client CLASS is wrapped (`wrapClientModule`, applied from the test's
 * `vi.mock` factories), not only the instances `getAwsClients()` hands out: a
 * provider that builds its own create client (`withoutServerErrorRetries`)
 * is captured the same way. A client from a package the test does NOT mock
 * is not captured: `tests/setup.ts`'s network fence fails the run on its call.
 */

export const ACCOUNT = '123456789012';
export const REGION = 'us-east-1';

const CREDENTIALS = { accessKeyId: 'AKIDFAKE', secretAccessKey: 'fake' };

/** The captured write sequence of the run in progress, one JSON line per request. */
export const wire: string[] = [];

/**
 * Every request of the run in progress, reads included, as `<Command> <path>`:
 * what a case with no properties pins (`TypeCase.noProperties`).
 */
export const calls: string[] = [];

/**
 * How many `send`s the run in progress made, including ones the SDK refused
 * before `build`, and how many of them were reads (`READ_COMMAND`).
 */
const sends = { count: 0, reads: 0 };

/** The write sequence's command inputs, `[command, input]` JSON, beside `wire`. */
const inputs: string[] = [];

/**
 * Command name (`CreateTopicCommand`) -> what it answers, merged over the
 * schema-generated output. Set per probe: a read listing what the bag under
 * probe declares, or a status a wait loop polls for.
 */
export type OutputOverride = (input: Record<string, unknown>) => Record<string, unknown>;
let overrides: Record<string, OutputOverride> = {};
export function setOutputOverrides(next: Record<string, OutputOverride> | undefined): void {
  overrides = next ?? {};
}
/** Merge `extra` over the overrides in force (a command it names answers `extra`'s). */
export function addOutputOverrides(extra: Record<string, OutputOverride>): void {
  overrides = { ...overrides, ...extra };
}

// A read delivers no property, so it is left out of the comparison: otherwise
// an update that lists subscriptions but never unsubscribes one still differs
// from one that does nothing. The read verbs the providers send: `Get`,
// `List`, `Describe`, `Head` (S3's HeadBucket / HeadObject) and `BatchGet`
// (CodeBuild). Not `Batch` alone (`BatchDeleteImage` writes) nor `Check`
// (License Manager's `CheckoutLicense` writes).
const READ_COMMAND = /^(Get|List|Describe|Head|BatchGet)/;

// --- Fake outputs from the operation's output schema --------------------------
//
// The static schema tuples `@smithy/core/schema` reads (the package is not a
// direct dependency, so they are walked here):
//   member     [ref, traits]
//   simple     [0, ns, name, traits, ref]
//   list       [1, ns, name, traits, valueRef]
//   map        [2, ns, name, traits, keyRef, valueRef]
//   structure  [3 | -3, ns, name, traits, memberNames, memberRefs]
//   union      [4, ns, name, traits, memberNames, memberRefs]
//   operation  [9, ns, name, traits, inputRef, outputRef]
// A bare number is a primitive: 0 string, 1 number, 2 boolean, 4-7 timestamp,
// 15 document, 17/19 big number, 21/42 blob, 64-127 list of (n & 63), 128-255
// map of (n & 63). A function is a lazy reference.

type SchemaRef = unknown;

const deref = (ref: SchemaRef): unknown => (typeof ref === 'function' ? ref() : ref);

function unwrap(ref: SchemaRef): unknown {
  let sc = deref(ref);
  // A member is a 2-tuple [ref, traits]; a simple schema wraps its target.
  for (;;) {
    if (Array.isArray(sc) && sc.length === 2) sc = deref(sc[0]);
    else if (Array.isArray(sc) && sc[0] === 0) sc = deref(sc[4]);
    else return sc;
  }
}

/**
 * A member a provider loops on while it is present: answering a value would
 * paginate forever, so it is left out of the OUTPUT structure, as on a last
 * page. Only at the top level, where pagination lives: a nested `SessionToken`
 * is data.
 */
const CONTINUATION = /^Next|Token$|Marker$/;

/**
 * How much of an operation's output the fake answers: every member (`full`,
 * the default), the output and the structures directly under it with nothing
 * nested below them (`shallow`), or only what an override answers (`bare`).
 * The read-back check (`sdk-wire-revert-readback.ts`) reads a live resource
 * with its optional blocks unset through the latter two.
 */
export type FakeShape = 'full' | 'shallow' | 'bare';
let fakeShape: FakeShape = 'full';
export function setFakeShape(next: FakeShape): void {
  fakeShape = next;
}

/** A string answer: an ARN or URL where the member is named for one, else a marker. */
function fakeString(member: string): string {
  if (/Arn$|ARN$/.test(member)) return `arn:aws:svc:${REGION}:${ACCOUNT}:fake-${member}`;
  if (/Url$|URL$/.test(member)) return `https://svc.${REGION}.amazonaws.com/${ACCOUNT}/fake`;
  if (member === 'Account') return ACCOUNT;
  return `fake-${member}`;
}

/**
 * A value of the schema's shape. Lists and maps answer empty (a list a
 * provider must see populated is an override); a structure recursion stops at
 * a shape already on the path, so a self-referencing shape terminates.
 */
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
  if (!Array.isArray(sc)) return undefined; // 'unit'
  if (sc[0] === 1) return [];
  if (sc[0] === 2) return {};
  if (sc[0] === 4) return undefined; // a union: no member chosen
  if (sc[0] === 3 || sc[0] === -3) {
    if (seen.has(sc)) return undefined;
    // A `shallow` answer stops at the resource's own description: a block it
    // nests is reported unset, as AWS reports a block nobody configured.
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
  // Every client this harness wraps is schema-serialized; one that is not
  // would silently answer nothing, so it fails instead.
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

// --- Capture -----------------------------------------------------------------

/**
 * An idempotency token the SDK fills in (`ClientToken`, `ClientRequestToken`,
 * Cloud Map's `CreatorRequestId` / `UpdaterRequestId`) is a fresh UUID per
 * call: left in, every two requests differ and no probe could ever be silent.
 * Only those members are normalized, so a declared value that happens to be a
 * UUID still reaches the comparison.
 */
const SDK_TOKEN =
  /("(?:ClientToken|ClientRequestToken|CreatorRequestId|UpdaterRequestId)"\s*:\s*")[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/gi;

/**
 * The clock-derived parts of a SigV4 presigned URL the SDK fills in: the RDS
 * client's cross-region `PreSignedUrl` (`StartDBInstanceAutomatedBackupsReplication`,
 * a cross-region read replica) is signed at the current SECOND, so two
 * recordings either side of a second boundary differ in `X-Amz-Date`, the
 * signature and, across midnight UTC, the credential scope's date
 * (go-to-k/cdkd#6126: `create is not deterministic` under host load). Matched
 * in each encoding the URL reaches the capture in: raw in the command input,
 * once encoded as a query-body value, twice inside it. Only these three are
 * normalized; the URL's other parameters (`KmsKeyId`, `SourceDBInstanceArn`)
 * are declared values and stay in the comparison.
 */
const EQ = '(?:=|%3D|%253D)';
const SLASH = '(?:/|%2F|%252F)';
const SIGV4_CLOCK = new RegExp(
  `(X-Amz-Date${EQ})\\d{8}T\\d{6}Z|(X-Amz-Signature${EQ})[0-9a-f]{64}|(${CREDENTIALS.accessKeyId}${SLASH})\\d{8}`,
  'g'
);

/** `text` with the SDK-filled tokens and presigning clock normalized. */
function normalizeSdkFilled(text: string): string {
  return text
    .replace(SDK_TOKEN, '$1<token>"')
    .replace(
      SIGV4_CLOCK,
      (_m, date?: string, sig?: string, cred?: string) =>
        `${date ?? sig ?? cred}${date ? '<date>' : sig ? '<signature>' : '<day>'}`
    );
}

/** The request body as text, the SDK-filled values in it normalized. */
function bodyText(body: unknown): string {
  // The JSON protocols hand the body over as bytes.
  const text =
    typeof body === 'string'
      ? body
      : body instanceof Uint8Array
        ? new TextDecoder().decode(body)
        : JSON.stringify(body ?? null);
  return normalizeSdkFilled(text);
}

/**
 * While set, every WRITE is answered by throwing: a probe that only asks
 * whether a create refuses BEFORE its first write stops at that write instead
 * of running on into waits a malformed value never satisfies. Reads answer as
 * ever, so a refusal made after a read (go-to-k/cdkd#7632) is still reached.
 */
let abortOnCall = false;
const ABORTED_AT_FIRST_CALL = 'sdk-wire-harness: aborted at the first write';

/** The context a state replay hands `create()` (and the rollback reversal `refuseCreate`). */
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
      // The command INPUT as the provider built it, in SDK member names and
      // before any protocol wrapping (`member.N`, XML, URI labels): what
      // `landingChains` reads to say WHICH member a value went to.
      // Bytes as their text: a code blob is one value, not a member per byte.
      // Read off the HOLDER: by the replacer, a Buffer is already its toJSON.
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
  // Every `send`, counted at its first step: a request the SDK's own
  // serialization refuses never reaches `build`, yet the provider did call.
  const sent =
    (next: (args: unknown) => Promise<unknown>, context: SmithyContext) => (args: unknown) => {
      sends.count++;
      if (READ_COMMAND.test(context.commandName ?? '')) sends.reads++;
      return next(args);
    };
  client.middlewareStack.add(sent as never, { step: 'initialize', name: 'wireSends' } as never);
  return client;
}

/**
 * The module with `className` replaced by a subclass that captures every
 * instance, with fake credentials and a default region. For a `vi.mock`
 * factory: `vi.mock('@aws-sdk/client-sns', async (orig) => (await
 * import('./sdk-wire-harness.js')).wrapClientModule(await orig(), 'SNSClient'))`.
 */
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

// --- The differential probe --------------------------------------------------

export type Bag = Record<string, unknown>;
export type Path = (string | number)[];

/** Every key path in the bag, so nested members are probed individually. */
export function paths(value: unknown, prefix: Path = []): Path[] {
  if (Array.isArray(value)) {
    return value.flatMap((v, i) => [[...prefix, i], ...paths(v, [...prefix, i])]);
  }
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([k, v]) => [[...prefix, k], ...paths(v, [...prefix, k])]);
  }
  return [];
}

/** The node holding the last segment of `path` (with `[...p, '']`, the node AT `p`). */
function parentOf(bag: Bag, path: Path): Record<string | number, unknown> {
  let node: Record<string | number, unknown> = bag;
  for (const seg of path.slice(0, -1)) node = node[seg] as Record<string | number, unknown>;
  return node;
}

/** `bag` with the value at `path` of another JSON kind: a scalar becomes an object, a container a string. */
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

/**
 * Whether changing `path` changes a create-only path: one at it, beneath it
 * (removing a parent removes its create-only member) or above it. Array
 * indices are dropped, as the schema's paths spell none. Path-precise, as the
 * engine's replacement check is: a nested create-only member leaves its
 * siblings updatable, unless the engine cannot walk `bag` to it. Above it,
 * only when `bag` holds a value there: removing a parent whose create-only
 * member is absent leaves that path `undefined` on both sides.
 */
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
 * `value` walked along `segments` of object keys, as the engine's
 * `valueAtPath` (`createOnlyChangeRequiresReplacement`) walks it: a `*`, or a
 * list or scalar where an object is expected, is unresolved, and the engine
 * then replaces on ANY change under that top-level. An absent container
 * resolves to `undefined`.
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

/**
 * The bag with the leaf at `path` changed: to `variant` when given, else to
 * the next of the schema's `members` when it lists the leaf's enum, else to
 * another value of its type (a string spelling a number or boolean, as a
 * schema typing one `string` has templates spell it, stays one). Undefined
 * for a non-leaf.
 */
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

// --- Where a varied value lands ----------------------------------------------
//
// Removal and variation see THAT the wire changed, not WHERE: a provider
// writing a property into a sibling member (`ReadCapacityUnits` sent as
// `WriteCapacityUnits`) changes the wire exactly as the right mapping does.
// So each vary probe that is not silent also diffs the two runs' command
// INPUTS and names the members whose value changed; one of them must be the
// varied leaf's own member (`wrongMember`).

/** A location in a command input: member names and list indices. */
type Location = (string | number)[];

/** Every leaf of a JSON value, by location. */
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

/** A JSON document carried as a string (a policy), parsed; else undefined. */
function embeddedJson(value: unknown): unknown {
  if (typeof value !== 'string' || !/^\s*[{[]/.test(value)) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

/** Locations whose value differs between two flattened inputs (either side). */
function changedLocations(a: Map<string, unknown>, b: Map<string, unknown>): Location[] {
  const changed: Location[] = [];
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const [va, vb] = [a.get(key), b.get(key)];
    if (va === vb) continue;
    const loc = JSON.parse(key) as Location;
    const [ja, jb] = [embeddedJson(va), embeddedJson(vb)];
    if (ja !== undefined && jb !== undefined) {
      // A policy document's statement changed: name the member INSIDE it.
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

/**
 * The sibling members naming the entry a `<base>Value` member belongs to
 * (`Key` / `Name` for `Value`, `AttributeName` for `AttributeValue`, `path`
 * for an API Gateway patch operation's `value`); none for any other member.
 */
function entryKeys(member: string): string[] {
  const m = /^(.*)(Value|value)$/.exec(member);
  if (!m) return [];
  const base = m[1]!;
  const keys = [`${base}Key`, `${base}Name`, `${base}key`, `${base}name`];
  return base === '' ? [...keys, 'path'] : keys;
}

/**
 * A member chain: the member names on a location's way, indices dropped.
 * Compared by its LAST member and that member's parent, so a value landing
 * in a same-named member under ANOTHER parent (`S3Configuration.Prefix` sent
 * as `S3BackupConfiguration.Prefix`) is told apart.
 */
type Chain = string[];

/**
 * The chains a changed location stands for: its own, and for an entry spelled
 * `{Key | Name | path, Value}` (a tag, an SNS attribute, an API Gateway patch
 * operation) the chain with the entry's key in place of `Value`.
 */
function chainsAt(loc: Location, flat: Map<string, unknown>): Chain[] {
  const members = loc.filter((s): s is string => typeof s === 'string');
  const chains: Chain[] = [members];
  let at = loc.length - 1;
  while (at >= 0 && typeof loc[at] === 'number') at--;
  for (const sibling of entryKeys(at >= 0 ? (loc[at] as string) : '')) {
    const v = flat.get(JSON.stringify([...loc.slice(0, at), sibling, ...loc.slice(at + 1)]));
    if (typeof v !== 'string') continue;
    const parents = members.slice(0, -1);
    // A patch path (`/*/*/caching/enabled`) names the member by its tail.
    const segs = v.split('/');
    chains.push([...parents, v], ...segs.map((_, i) => [...parents, segs.slice(i).join('')]));
  }
  return chains;
}

export type { CommandRoot } from './sdk-wire-call-roots.js';

/**
 * Every member chain whose value differs between two runs' inputs. Requests
 * pair up by command and occurrence; an unpaired one (a vary that switches
 * StartLogging to StopLogging) contributes every chain it has, so a leaf whose
 * name and parent happen to occur in it passes whatever it carries: a bound.
 */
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
    // A root (`<command>` or `<command>:<name>`) sent more than once: a value
    // in the other call would match. A rooted one counts too, so a root that
    // names two calls alike (two GSIs, both `:index`) must say so
    // (`sdk-wire-call-roots.ts`).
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
          // Rooted at the COMMAND: a leaf the SDK input spreads at its top
          // level is told apart by which call carries it.
          const rooted = [command, ...c];
          chains.set(rooted.join('.'), rooted);
        }
      }
    }
  }
  return [...chains.values()];
}

/** Member names compared case- and punctuation-blind: REST JSON spells `functionName`. */
const memberKey = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Members a protocol or model wraps a list or map in, beneath the member itself. */
const WRAPPERS = new Set(['items', 'item', 'member', 'values', 'entry', 'value']);

/**
 * Where `landed`'s own member sits once trailing wrappers are skipped, when it
 * is `name`; else -1. `Aliases.Items` is `Aliases`. A dotted `members` rename
 * (`Expiration.Days`) names the last members in order, and the index is its
 * first: the parent check continues above it.
 */
function memberAt(landed: Chain, name: string, dotted = false): number {
  // Only a rename is split: a CFn map key may carry dots (`spark.a`).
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

/**
 * The chains the leaf at `path` of `bag` may land as: its own; for an entry's
 * `<base>Value` with a string key sibling, ONLY the chain the key names (the
 * bare `Value` is in every entry, so it would accept another entry's); for a
 * `Key` / `Name`, also its value before and after (it may BE a map key).
 */
function expectedChains(bag: Bag, alt: Bag, path: Path): Chain[] {
  const chain = path.filter((s): s is string => typeof s === 'string');
  if (chain.length === 0) return [];
  // A list element is the list's own member.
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

/** A bag path as `MEMBER_RENAMES` keys it: its member names, indices dropped. */
const renameKey = (path: Path): string =>
  path.filter((s) => typeof s === 'string').join('.');

/**
 * Where `name` (dotted: several members in order) ends right above `pos` in
 * `landed`, wrappers not spelled like it skipped; its first index, else -1.
 */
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

/**
 * The renames `landed` needs to be `e` (empty: none), or undefined when it is
 * not. Its last member must be the leaf (or a `members` rename), and every
 * CFn ancestor must sit right above the level below it, wrappers skipped, so
 * a value cannot land under an extra parent (`S3BackupConfiguration`) that
 * only happens to sit below the right grandparent. A level may instead match
 * a `containers` name for its bag path (dotted when the SDK adds a level of
 * its own: `Destination.S3BucketDestination`), or the COMMAND at the chain's
 * root when the SDK spreads that parent's children at the top of a call
 * (`MethodResponses` -> `PutMethodResponseCommand`), which then stands for
 * every ancestor above it.
 */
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
    // The CFn name itself is one member even when it carries a dot.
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
      // The command itself (`PutMethodResponseCommand`): the call carries
      // this subtree, so the ancestors above it have no member to compare.
      if (pos === 0) return needed;
    } else {
      return undefined;
    }
  }
  return needed;
}

/**
 * Whether the varied leaf at `path` landed as one of its expected chains
 * (`chainNeeds`), recording in `used` the renames a match needed when no
 * match needs none, so one the mapping no longer needs goes stale. A
 * `transformed` path is accepted only when nothing else matches and SOMETHING
 * changed. Undefined when it landed right; else the chains it did land as,
 * which is what a rename would have to name.
 */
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
    // The cheapest explanation: fewest renames.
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

/**
 * The trace of one vary probe, from two runs' recorded command inputs
 * (`[command, input]` JSON lines): what `probe` asserts on, exposed so the
 * tracer's own discrimination is pinned (`sdk-wire-tracer.test.ts`).
 */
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

/**
 * A recorded run's command inputs, for `landingChains`. Kept beside the
 * outcome rather than on it: suites compare outcomes whole (`{ threw: false,
 * wire: '' }`), and the wire is what they pin.
 */
const inputsOf = new WeakMap<Outcome, string[]>();

/** A recorded run's command inputs, `[command, input]` JSON lines (none if it threw). */
export function inputsOfOutcome(outcome: Outcome): readonly string[] {
  return inputsOf.get(outcome) ?? [];
}

/** What a recorded run threw, beside its outcome (as `inputsOf`). */
const errorsOf = new WeakMap<Outcome, unknown>();

/** Whether `error` or a cause beneath it is a JavaScript runtime error, not a refusal. */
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
  /**
   * Dotted create-only paths (`createOnlyOf`): the engine replaces when the
   * value AT one changes, so an update probe whose change touches one (at it,
   * beneath it or above it; `touchesCreateOnly`) is skipped.
   */
  createOnly: ReadonlySet<string>;
  bag: Bag;
  /** Path label -> the value a removal-throwing leaf is varied to. */
  variants?: Record<string, unknown>;
  /**
   * Arms the fake reads for the live resource `bag` describes, before each
   * provider call: the previous bag on an update, `{}` on a create.
   */
  arm?: (physicalId: string, bag: Bag) => void;
  /**
   * What every `update()` receives as its context, e.g. the record's
   * `recordedAttributes`. The `drift --revert` / rollback flags
   * (`desiredFromAwsReadback`, `replayingState`) are not probed here: their
   * arms are outside what the template-path comparisons observe.
   */
  updateContext?: UpdateContext;
  /** CFn leaf name -> the SDK members it may land in under another name. */
  renames?: TypeRenames;
  /** Command -> which of its calls a request is (`CommandRoot`). */
  roots?: Readonly<Record<string, CommandRoot>>;
}

export interface ProbeResult {
  /** Probes whose removal (or variation) left the write sequence unchanged. */
  silent: string[];
  /** Probes where the reduced side THREW: removal cannot observe delivery there. */
  removalThrows: string[];
  /** The message of each removal throw, for diagnosing an unexpected entry. */
  messages: Record<string, string>;
  /**
   * Vary probes whose value landed in no member of the leaf's name nor an
   * accepted rename: probe label -> the members it did land in.
   */
  wrongMembers: Record<string, string>;
  /** The renames (`<leaf>-><member>`) some probe needed. */
  usedRenames: Set<string>;
  /** Commands a traced probe saw sent more than once with no root. */
  repeated: Set<string>;
  /**
   * Top-level properties whose `update-remove` probe is NOT silent: removing
   * one from the template makes `update()` send something it would not send
   * had the previous bag lacked it (a reset). Each needs a measurement
   * (`sdk-wire-removal-resets.ts`).
   */
  removalResets: string[];
  /**
   * Structs (`Parent.Path`, list indices as `*`) a NESTED member's removal
   * reaches without a throw: the population `sdk-wire-nested-removals.ts`
   * must cite (#7683).
   */
  nestedRemovals: string[];
  /**
   * `<probe label> <empty send>` for each empty string a NESTED member's
   * removal makes update() send beyond the unremoved run (#7943,
   * `sdk-wire-nested-empty.ts`).
   */
  nestedEmptySends: string[];
  /**
   * `<A>+<B>` -> the request members B's solo removal targets that removing
   * A and B together lacks: the population `sdk-wire-combined-removals.ts`
   * must cite (#7683).
   */
  combinedRemovals: Record<string, string[]>;
  /**
   * Create probes where `refuseCreate` disagrees with `create()`'s pre-flight
   * (`refuseCreateMismatch`): probe label -> what each side did.
   */
  refuseCreateMismatches: Record<string, string>;
}

/**
 * go-to-k/cdkd#7627: a destroy-then-create replacement deletes the old
 * resource before `create()`, so a template `create()` refuses before its
 * first AWS call must be refused by `refuseCreate` too, which every
 * replacement arm runs BEFORE the delete — with the same message, and nothing
 * else: a `refuseCreate` throwing where `create()` proceeds would block a
 * replacement the create accepts. Run right after `record(create(bag))`,
 * while `sends` still counts that create's calls. Undefined when the two
 * agree.
 *
 * go-to-k/cdkd#7632: the arms then await `refuseCreateAfterReads`, so a
 * refusal `create()` makes after its READS (`READ_COMMAND`, or none: the
 * client's region) and before its first write must be that hook's, with the
 * same message: awaited with the same armed reads (`rearm`), it must throw it,
 * and send no write. Where `create()` reaches a write or succeeds, it must
 * throw nothing. A refusal before any call may be the hook's when
 * `refuseCreate` lets it through (a refusal decided by the client's region).
 *
 * A runtime error (`TypeError` & co.) before any write is no refusal to
 * mirror; with `crashExempt` (the wrong-JSON-kind probe, a value
 * CloudFormation's schema validation refuses before any handler runs) it is
 * ignored, anywhere else it is reported like a refusal, so a crash on an
 * ordinary template cannot pass unseen.
 *
 * Bounds (go-to-k/cdkd#7627): the probes remove, vary (to the next enum
 * member, or another value of the same kind) and re-kind each path, so a
 * refusal of a value of the RIGHT kind out of its range (a `DelaySeconds`
 * above 900) is reached only when a bag already carries such a value; the
 * shared driver's cases cover those per provider. A read answering what
 * trips a refusal (another owner holding a name) is reached only where an
 * arm answers it (`sdk-wire-read-refuse-7632.test.ts`). And only AWS calls
 * are observed: a non-SDK side effect of either hook (a module-level cache,
 * an idempotency token, `reportCreatedResource`) is not, which the pre-flight
 * contract in docs/provider-rules.md forbids instead.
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
  // Refused after reads alone: a write the harness aborted is a write.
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
  // The arms await the read-side hook only once `refuseCreate` let the bag
  // through.
  let hookRefused: string | undefined;
  if (p.refuseCreateAfterReads && refused === undefined) {
    rearm?.();
    calls.length = 0;
    sends.count = 0;
    sends.reads = 0;
    const outer = abortOnCall;
    // A write the hook sends is refused, never answered.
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
    // A refusal decided by the client's region: the read-side hook's.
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

/**
 * Removing any one path must change what reaches the wire; if it does not, the
 * member is dropped. Probed on create, and on update in both directions, with
 * ONE argument varying per comparison: an `update()` that re-sends every desired
 * attribute would otherwise mask a change on the side under test.
 *
 * - `create`: `create(full)` vs `create(full - P)`
 * - `update-add`: `update(next=full, prev=full-P)` vs `update(next=full-P, prev=full-P)`
 *   (only `next` varies)
 * - `update-remove`: `update(next=full-P, prev=full)` vs `update(next=full-P, prev=full-P)`
 *   (only `prev` varies, so the removal-reset path is what is observed)
 *
 * A reduced side that THROWS is not delivery: it lands in `removalThrows`, and
 * that path is probed instead by changing its value: on update,
 * `update(next=full, prev=base)` vs `update(next=alt, prev=base)`, where `base`
 * lacks the leaf's parent so both sides make the same call and only the value
 * differs.
 *
 * Removal sees only THAT a member is sent, not WHAT: a create sending a fixed
 * value whenever the member is present passes it. So every scalar leaf is also
 * varied on create, `create(full)` vs `create(alt)` (`create-vary`), whether or
 * not its removal threw: the only probe that reads the VALUE of a create-only
 * leaf, which no update observes.
 *
 * An update probe whose change touches a create-only path (at, under or above
 * it) is skipped: the engine replaces instead of calling `update()`.
 *
 * Every vary probe that is NOT silent is also traced: among the member chains
 * whose value changed between the two runs' command inputs, one must end in
 * the leaf's own member UNDER its own parent (`wrongMembers` otherwise), so a
 * value sent in a sibling member, or in a same-named member of another parent
 * (`S3Configuration.Prefix` as `S3BackupConfiguration.Prefix`), fails even
 * though the wire changed. `sdk-wire-member-renames.ts` names the accepted
 * exceptions. Bounds: only a vary probe is traced, so a container whose
 * removal is the only evidence (an empty list) is not; a TOP-LEVEL leaf has no
 * parent to compare, so it matches a same-named member anywhere, and the
 * outermost CFn ancestor may sit under any SDK member (or command); a
 * container named by its command accepts any child of that parent at the
 * top of that call; several calls of one command are told apart by
 * `sdk-wire-call-roots.ts`'s roots, or carry a reason there why they need
 * not be (one call per list item: an item's value sent with another item is
 * not seen; a global table's replica settings that go out on a regional
 * client's CreateTable / UpdateContinuousBackups / TagResource differ only by
 * that client's region, which those inputs do not carry); a `transformed` path is not
 * traced at all; and a
 * value landing in its own member AND another passes (the other's own value,
 * then lost, is what its removal and vary probes report silent).
 */
/** Arm the fake reads for `bag`: the case's own `arm`, else no overrides. */
export function armFor(c: Pick<ProbeCase, 'arm' | 'physicalId'>, bag: Bag): void {
  if (c.arm) c.arm(c.physicalId, bag);
  else setOutputOverrides(undefined);
}

export async function probe(c: ProbeCase): Promise<ProbeResult> {
  const p = c.provider();
  // What the fake reads answer is the live resource: on an update, the
  // PREVIOUS bag, which is what the last deploy left there. A provider that
  // plans against AWS rather than `previousProperties` then sees the same
  // difference one that diffs the two bags does.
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
  // Every create probe below, recorded and checked against `refuseCreate`.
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
    // The same bag replayed from state (`replayingState`, the rollback's
    // delete-first reversal): a pre-flight exempting the replay must be
    // exempted on both sides, so a `refuseCreate` that drops its context
    // fails here. Only its outcome before a write matters, so it stops at
    // the first write.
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
  // Every create comparison is made against `full`, so a throwing `full` would
  // make them vacuous; `settled` guards that a no-op update succeeds at all.
  expect(full).toMatchObject({ threw: false });
  expect(settled).toMatchObject({ threw: false });
  // The same call must send the same requests: a value drawn afresh per call
  // (a token, a timestamp, a random draw) differs on every comparison, which
  // would make every probe below pass whatever reaches the wire.
  expect(await record(create(c.bag)), 'create is not deterministic').toEqual(full);
  expect(await record(update(c.bag, c.bag)), 'update is not deterministic').toEqual(settled);
  const fullWire = (full as { wire: string }).wire;
  const enums = fixtureOf(c.resourceType).propertyEnums ?? {};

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
  // Through `traceLanding`, the seam sdk-wire-tracer.test.ts pins.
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
    // go-to-k/cdkd#7627: the path's value of the wrong JSON kind, which a
    // create's shape guards refuse; only `refuseCreate` reads this probe.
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
      // A top-level removal the wire SEES: update() sends something (a reset
      // value, a Delete* / Disable* call, a full-replace call without the
      // property) only because the previous bag carried it.
      if (!removed.threw && !kept.threw && path.length === 1 && removed.wire !== kept.wire) {
        removalResets.push(label);
      }
      // ...and every member, at any depth, whose removal the wire sees: the B
      // of a combined removal (`combinedRemovalsOf`).
      if (
        !removed.threw &&
        !kept.threw &&
        removed.wire !== kept.wire &&
        (path.length === 1 || nestedRemovalStruct(path) !== undefined)
      ) {
        memberResets.push(path);
      }
      // A NESTED member's removal, whatever update() sends for it (#7683): an
      // API that keeps an omitted member and one that resets it look alike on
      // the wire, so every such struct must cite its measurement.
      const struct = nestedRemovalStruct(path);
      if (!removed.threw && !kept.threw && struct !== undefined) {
        nestedRemovals.push(struct);
        // ...and never answers it with an empty placeholder (#7943).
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
    // Every updatable scalar leaf is also varied on update, whether or not its
    // removal threw: a provider that skips its setter while next equals prev
    // makes the removal comparisons call-versus-no-call, which any call passes
    // whatever it carries. Varying the value with `prev` fixed observes WHAT
    // the call sends (an empty container has no value to vary). Every scalar
    // leaf, create-only ones included, is varied on create for the same
    // reason (`create-vary`, above `probe`).
    const scalar = isLeaf && leaf !== null && typeof leaf !== 'object';
    const varyOnUpdate = updateThrew || (scalar && !replaces);
    const varyOnCreate = createThrew || scalar;
    if (!varyOnCreate && !varyOnUpdate) continue;
    // A container whose removal throws (a required list or document) cannot be
    // varied, but each path beneath it is probed on its own: those probes are
    // its delivery evidence. An EMPTY one has none, so it stays silent below.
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

/**
 * The A sides `combinedRemovalsOf` removes beside member `b`, each a set of
 * paths removed together (go-to-k/cdkd#8241): every member of `b`'s struct
 * and of each struct enclosing it (a sibling of `b` or of one of its
 * ancestors, never an ancestor itself, whose removal would remove `b`), one
 * at a time; and, where `b`'s struct holds two or more, all of them at once
 * (the struct left with `b`'s removal at its required members only, `{}`
 * where it has none). A list's elements are not members: its writer replaces
 * the whole list. A member is left out where its removal changes a
 * create-only path (the engine replaces) or the schema requires it: the
 * top level's `required`, or the nested `required` list at its struct's path.
 */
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

/** `flagged[key]` raised to hold each member of `units` as often as `units` does. */
function mergeMost(flagged: Record<string, string[]>, key: string, units: readonly string[]): void {
  const most = new Map<string, number>();
  for (const list of [flagged[key] ?? [], units]) {
    const n = new Map<string, number>();
    for (const u of list) n.set(u, (n.get(u) ?? 0) + 1);
    for (const [u, k] of n) most.set(u, Math.max(k, most.get(u) ?? 0));
  }
  flagged[key] = [...most].flatMap(([u, n]) => Array<string>(n).fill(u));
}

/**
 * go-to-k/cdkd#7683, widened by #8241: each `<A>+<B>` whose combined removal
 * lacks a reset B's removal alone targets (`skippedResetUnits`, the shape of
 * #7677), with the request members it lacks. B ranges over `resets`: every
 * member, top-level or nested, whose solo removal sends something. A over
 * `combinedPartners(B)`.
 */
async function combinedRemovalsOf(
  c: ProbeCase,
  resets: readonly Path[],
  update: (next: Bag, prev: Bag) => () => Promise<unknown>
): Promise<Record<string, string[]>> {
  const fixture = fixtureOf(c.resourceType);
  const enums = fixture.propertyEnums ?? {};
  // A required top-level is never removed from a valid template.
  const required = new Set(fixture.definitionRequired?.['#top'] ?? []);
  // `bag` with every scalar leaf at or under `at` varied.
  const variedAt = (bag: Bag, at: Path): Bag =>
    paths(bag)
      .filter((p) => p.length >= at.length && at.every((seg, i) => p[i] === seg))
      .reduce((out, p) => {
        const label = p.join('.');
        const variant = c.variants && label in c.variants ? { value: c.variants[label] } : undefined;
        return varied(out, p, variant, enums[schemaKey(p)]) ?? out;
      }, bag);
  // Run `update(next, prev)`; `replaced` when it re-created the resource.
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
    // Two updates with B absent on both sides, each changing another leaf,
    // the nearest to B first (so they send B's request field whenever it is
    // sent per field): where B's removal sends nothing beyond them, it resets
    // nothing itself.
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
    // Such a B keeps its own struct's pairs (a default re-sent with every
    // change can still be dropped beside a sibling's removal, #7677); only
    // its enclosing structs' pairs are not run.
    // Never for an explicit default: B's own member sent while the template
    // omits it (a retention period's `14`) keeps every pair.
    // B's member and its struct's name (when it has one), as the wire spells
    // them: a same-named member of another struct is not B.
    // List indices count: a same-named member of another element is not B.
    const tag = (seg: string | number): string =>
      typeof seg === 'number' || /^\d+$/.test(seg) ? `#${seg}` : memberKey(seg);
    const named = b.flatMap((seg, i) => (typeof seg === 'string' ? [i] : []));
    const bTail = b.slice(named.length > 1 ? named[named.length - 2]! : 0).map(tag);
    const bKey = bTail.join('.');
    const sendsB = inputsOfOutcome(soloRemoved.outcome).some((line) => {
      const out: Path[] = [];
      const walk = (v: unknown, at: Path): void => {
        if (v !== null && typeof v === 'object') {
          for (const [k, x] of Object.entries(v)) walk(x, [...at, k]);
        } else out.push(at);
      };
      walk((JSON.parse(line) as [string, unknown])[1], []);
      return out.some((at) => {
        return at.map(tag).slice(-bTail.length).join('.') === bKey;
      });
    });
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
      // A combined removal that REPLACES the resource owes no reset: the new
      // one never held B (an SNS subscription re-created for a dropped
      // `SubscriptionRoleArn`).
      if (combinedRemoved.replaced || combinedRemoved.outcome.threw || combinedKept.outcome.threw) {
        continue;
      }
      const runs: CombinedRuns = {
        soloRemoved: inputsOfOutcome(soloRemoved.outcome),
        soloKept: inputsOfOutcome(soloKept.outcome),
        // A refused variation strips nothing: A's own members then show up.
        soloVaried: inputsOfOutcome((soloVaried.outcome.threw ? soloRemoved : soloVaried).outcome),
        combinedRemoved: inputsOfOutcome(combinedRemoved.outcome),
        combinedKept: inputsOfOutcome(combinedKept.outcome),
        combinedBag: neither,
        b,
      };
      let skipped = skippedResetUnits(runs);
      if (skipped.length > 0) {
        // Only now: what B's removal sends from a bag that never had A.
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

// --- Cases and the suite that runs them ---------------------------------------

/** Why a removal throws, and a needle its message must match. */
export interface Throw {
  why: string;
  says: RegExp;
}

export interface BagCase {
  name: string;
  bag: Bag;
  variants?: Record<string, unknown>;
  /** Overrides the type's `arm` for this bag, e.g. a live state no bag spells. */
  arm?: (physicalId: string, bag: Bag) => void;
  /** Probe label -> why it is silent. Exact: a fixed gap must leave the list. */
  expectedSilent?: Record<string, string>;
  /**
   * Probe label -> why removing that path throws. Exact, like `expectedSilent`,
   * and each throw's message must match its needle: a throw for another reason
   * is not the refusal the entry names.
   */
  expectedRemovalThrows?: Record<string, Throw>;
}

export interface TypeCase {
  resourceType: string;
  provider: () => ResourceProvider;
  physicalId: string;
  createOnly: ReadonlySet<string>;
  /** Arms the fake reads for a bag (default: none), e.g. what a list answers. */
  arm?: (physicalId: string, bag: Bag) => void;
  /** What every `update()` receives as its context (the record's attributes). */
  updateContext?: UpdateContext;
  /**
   * Top-levels whose `update()` re-sends the WHOLE value from `next` and never
   * reads `prev`: every `update-remove` probe at or under such a key is silent
   * by design (`next` alone delivers it, as its `update-add` probe observes).
   */
  wholeFromNext?: { keys: (key: string) => boolean; reason: string };
  /** `handledProperties` entries no bag carries, each with the reason. */
  exempt: Record<string, string>;
  /**
   * `<Top>.<path>` -> why no bag carries that nested path (array indices
   * dropped) of a carried top-level the schema fixture's `nestedPropertyPaths`
   * lists.
   */
  nestedExempt?: Record<string, string>;
  /**
   * Bag path label (` variant` appended for a variant) -> why a bag carries a
   * value the schema fixture's `propertyTypes` / `propertyEnums` do not admit
   * there. Exact: a fixed value must leave the list.
   */
  schemaExempt?: Record<string, string>;
  /**
   * Removal probes that only see THAT the wire changed, not WHICH member it
   * names: removing one element of a two-element list (or one key of a map)
   * from `bags[0]` must send `command` exactly once, naming `names` and not
   * `notNames` in its query string or body. With `where`, only `command`
   * requests whose body contains it count (a clear among the same command's
   * writes).
   */
  targets: { path: Path; command: string; names: string; notNames: string; where?: string }[];
  bags: BagCase[];
  /**
   * A type whose `handledProperties` is EMPTY (every schema property is
   * read-only), so there is no bag to probe: `bags`, `exempt` and `targets`
   * stay empty, and `create({})` / `update({}, {})` must succeed sending
   * exactly `calls` (`<Command> <path>`, reads included, in order). The
   * create must return `createdId` (exactly, or matching a pattern; the
   * type's `arm` answers the reads); the update must keep `physicalId`, unreplaced.
   */
  noProperties?: {
    reason: string;
    calls: { create: string[]; update: string[] };
    createdId: string | RegExp;
  };
}

interface SchemaFixture {
  createOnlyPropertyPaths: string[][];
  nestedPropertyPaths?: Record<string, string[]>;
  /** Path (`[]` for list elements) -> the `type` names it admits, `|`-joined. */
  propertyTypes?: Record<string, string>;
  /** Path -> the only values it admits. */
  propertyEnums?: Record<string, unknown[]>;
  /** Definition -> its required members; `#top` holds the top level's. */
  definitionRequired?: Record<string, string[]>;
  /** Dotted struct path (no list indices) -> its required members. */
  nestedRequired?: Record<string, string[]>;
}

/** A type's committed schema fixture. */
function fixtureOf(resourceType: string): SchemaFixture {
  const file = new URL(
    `../../fixtures/cfn-schemas/${resourceType.replaceAll('::', '-')}.json`,
    import.meta.url
  );
  return JSON.parse(readFileSync(file, 'utf8')) as SchemaFixture;
}

/** A type's create-only paths, dotted, from its committed schema fixture. */
export function createOnlyOf(resourceType: string): ReadonlySet<string> {
  return new Set(fixtureOf(resourceType).createOnlyPropertyPaths.map((p) => p.join('.')));
}

/** Top-level -> every dotted nested path beneath it (no array indices), from the fixture. */
function nestedPathsOf(resourceType: string): Record<string, string[]> {
  return fixtureOf(resourceType).nestedPropertyPaths ?? {};
}

/** A bag path as the fixture's `propertyTypes` keys it: `Tags.0.Key` is `Tags[].Key`. */
export function schemaKey(path: Path): string {
  return path.map((seg, i) => (typeof seg === 'number' ? '[]' : i === 0 ? seg : `.${seg}`)).join('');
}

/** A JSON value's JSON Schema type name; an integral number is an `integer`. */
function jsonTypeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

/**
 * Why `value` at `path` is not what the type's schema admits there (a type it
 * does not list, or a scalar outside its enum); undefined when it is, or
 * when the schema does not constrain the path.
 */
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

/**
 * Every bag value (containers and leaves, and each declared variant) the
 * type's schema does not admit, by probe label (` variant` appended for a
 * variant): the mismatch in each.
 */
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
 * How a nested path no bag carries is announced. A schema refresh adding a
 * nested key reds exactly this, and `scripts/diagnose-schema-refresh.mjs`
 * greps its log for it (as its own `WIRE_MISSING_NESTED`, fenced equal).
 */
export const WIRE_MISSING_NESTED = 'sdk-wire-coverage: MISSING nested paths on';

export const TAGS_REFUSED: Throw = {
  why: 'a Tags entry without its Key or Value is refused before any call (go-to-k/cdkd#3994)',
  says: /is not a list of tags/,
};

/** `TAGS_REFUSED` for `Tags.<i>.Key` / `.Value`, i < `count`, in each direction. */
export const TAG_THROWS = (directions: string[], count: number): Record<string, Throw> =>
  Object.fromEntries(
    directions.flatMap((d) =>
      Array.from({ length: count }, (_, i) => [
        [`${d}:Tags.${i}.Key`, TAGS_REFUSED],
        [`${d}:Tags.${i}.Value`, TAGS_REFUSED],
      ]).flat()
    )
  );

// Not a gap: the value IS what the service holds when the member is unset (no
// filter, raw delivery off, type String, no pattern / description / key), so
// sending it and omitting it leave the same resource.
export const DECLARED_DEFAULT = 'the declared value is what an unset member reads as';

/** The per-type wire suite over `cases`: property coverage, path delivery, targets. */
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
      // An empty set is a case only when the case says so, with its reason;
      // and a case saying so must handle nothing.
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
      // A path the shipped SDK does not model routes its resource through
      // Cloud Control (#6690), so no SDK wire carries it.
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
        // Path-scoped: a member counts only at the depth the schema puts it.
        const seen = new Set(
          carriers.flatMap((v) =>
            paths(v).map((p) => p.filter((seg) => typeof seg === 'string').join('.'))
          )
        );
        for (const path of schemaPaths) {
          const label = `${top}.${path}`;
          if (label in exempt) {
            // A stale exemption: a bag now carries it.
            expect(seen.has(path), label).toBe(false);
          } else if (!seen.has(path)) {
            missing.push(label);
          }
        }
      }
      // The message is what a schema-refresh PR's diagnosis reads the paths
      // from (`parseWireMissingNested`): one line, the type, then the paths.
      expect(
        missing,
        `${WIRE_MISSING_NESTED} ${t.resourceType} [${missing.join(' ')}]`
      ).toEqual([]);
      // An exemption naming no schema path is stale too.
      for (const label of Object.keys(exempt)) {
        const [top, ...rest] = label.split('.');
        expect(nested[top!] ?? [], label).toContain(rest.join('.'));
      }
    });

    // A bag value no valid template holds probes a shape no CDK app sends: a
    // provider mishandling the real one stays green. Legacy-schema types (no
    // `handlers`) carry no `propertyTypes`, so this check is out of scope for them.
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
        // `record` keeps the wire, not the result, so each run hands it out.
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
      // go-to-k/cdkd#7627: every create probe's pre-flight refusal is
      // `refuseCreate`'s too, and nothing else is. A type still listed as
      // unwired may only lack `refuseCreate`, and must still need it.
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
      // A removal update() answers by SENDING something must cite what
      // CloudFormation does on the same removal (#7506).
      const ledger = REMOVAL_RESETS[t.resourceType] ?? {};
      for (const key of rest.removalResets) resetsSeen.add(key);
      for (const key of rest.nestedRemovals) nestedSeen.add(key);
      const unrecorded = rest.removalResets.filter((key) => !Object.hasOwn(ledger, key));
      expect(unrecorded, unrecordedRemovalMessage(t.resourceType, unrecorded)).toEqual([]);
      // A nested member's removal must cite how the API treats the omitted
      // member, measured against CloudFormation (#7683).
      const nestedLedger = NESTED_REMOVALS[t.resourceType] ?? {};
      const unrecordedNested = [...new Set(rest.nestedRemovals)].filter(
        (key) => !Object.hasOwn(nestedLedger, key)
      );
      expect(
        unrecordedNested,
        unrecordedNestedRemovalMessage(t.resourceType, unrecordedNested)
      ).toEqual([]);
      // ...and must not send an empty placeholder for it (#7943).
      const emptyLedger = NESTED_EMPTY_SENDS[t.resourceType] ?? {};
      for (const s of rest.nestedEmptySends) emptySeen.add(s);
      const unrecordedEmpty = rest.nestedEmptySends.filter((s) => !Object.hasOwn(emptyLedger, s));
      expect(unrecordedEmpty, unrecordedNestedEmptyMessage(t.resourceType, unrecordedEmpty)).toEqual(
        []
      );
      // A combined removal must not skip a reset the solo removal targets,
      // beyond the members its row pins (#7683, the shape of #7677).
      noteCombinedRemovals(combinedSeen, rest.combinedRemovals);
      const unpinned = unpinnedCombinedRemovals(t.resourceType, rest.combinedRemovals);
      expect(
        Object.keys(unpinned),
        unrecordedCombinedRemovalMessage(t.resourceType, unpinned)
      ).toEqual([]);
      // A varied value must land in its own member (or an accepted rename):
      // probe label -> the members it landed in instead.
      expect(wrongMembers, 'landed in another member; see sdk-wire-member-renames.ts').toEqual({});
      const byDesign = t.wholeFromNext;
      const wholeFromNext = byDesign
        ? paths(b.bag)
            .filter((p) => byDesign.keys(String(p[0])) && !touchesCreateOnly(t.createOnly, p, b.bag))
            .map((p) => `update-remove:${p.join('.')}`)
            // A removal that throws is a removal throw, not a silent probe.
            .filter((label) => !(label in (b.expectedRemovalThrows ?? {})))
        : [];
      const expectedSilent = [...new Set([...Object.keys(b.expectedSilent ?? {}), ...wholeFromNext])];
      // One assertion, so a failure shows both lists and each throw's message.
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
      // Deterministic CPU work, no I/O: the combined removals (#8241) run
      // three updates per member pair, about 5 s for the largest bag on a
      // loaded runner, past the default timeout.
    }, 30_000);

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
      // A REST protocol carries the named member in the query string (DLM's
      // `UntagResource` sends `tagKeys` there, with no body), so the query
      // counts beside the body; the path and headers do not.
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

    // After the bag probes, which record what they needed: a rename no probe
    // reached is stale (the mapping now uses the member's own name, or the
    // bag no longer carries the path), and staying listed it would excuse a
    // regression into that member.
    // A command sent twice lets a value in the other call match: each must be
    // rooted, or carry a reason (sdk-wire-call-roots.ts); a reason no probe
    // needs any more is stale.
    it('declares roots or a reason for every repeated command', (ctx) => {
      if (bagsProbed < t.bags.length) ctx.skip();
      expect([...repeatedSeen].sort()).toEqual(Object.keys(callRoots.repeated ?? {}).sort());
    });

    // After the bag probes: a row whose removal no bag sees reset any more
    // (a KEEP fix, or the property left the bags) is stale, and staying
    // listed it would excuse a later reset of that property unmeasured.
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

    // After the bag probes: a struct no bag reaches any more is stale.
    it('lists in the nested-removal ledger only structs a nested removal still reaches', (ctx) => {
      if (bagsProbed < t.bags.length) ctx.skip();
      const rows = Object.keys(NESTED_REMOVALS[t.resourceType] ?? {});
      const stale = rows.filter((key) => !nestedSeen.has(key));
      expect(
        stale,
        `${t.resourceType}: no bag removes a member of these any more; delete their rows from ` +
          `${NESTED_REMOVAL_LEDGER_FILE} and lower MAX_NESTED_UNMEASURED / MAX_NESTED_REQUIRED_ONLY ` +
            'for each row carrying that marker'
      ).toEqual([]);
    });

    // After the bag probes: an empty send no bag makes any more is stale.
    it('lists in the nested-empty ledger only empty sends a nested removal still makes', (ctx) => {
      if (bagsProbed < t.bags.length) ctx.skip();
      const rows = Object.keys(NESTED_EMPTY_SENDS[t.resourceType] ?? {});
      expect(
        rows.filter((key) => !emptySeen.has(key)),
        `${t.resourceType}: no bag makes these empty sends any more; delete their rows`
      ).toEqual([]);
    });

    // After the bag probes: a pair no bag flags any more, or a pinned member
    // no bag skips any more, is stale.
    it('lists in the combined-removal ledger only pairs and members a bag still skips', (ctx) => {
      if (bagsProbed < t.bags.length) ctx.skip();
      expect(
        staleCombinedRemovals(t.resourceType, combinedSeen),
        `${t.resourceType}: removing these together no longer skips these members; delete them (or ` +
          `the row) from ${COMBINED_REMOVAL_LEDGER_FILE}, lowering MAX_COMBINED_UNMEASURED for each ` +
          'unmeasured row deleted'
      ).toEqual({});
    });

    // After the bag probes: an unwired row whose create refuses nothing any
    // more before its first call is stale.
    it('lists as unwired for refuseCreate only a type whose create still refuses before any call', (ctx) => {
      if (bagsProbed < t.bags.length || !Object.hasOwn(REFUSE_CREATE_UNWIRED, t.resourceType)) {
        ctx.skip();
      }
      expect(unwiredSeen.size, `${t.resourceType}: leave REFUSE_CREATE_UNWIRED`).toBeGreaterThan(0);
    });

    describeRevertReadback(t);

    it('uses every accepted rename', (ctx) => {
      // A filtered run (`-t`) probes only some bags; their usage says nothing.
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
