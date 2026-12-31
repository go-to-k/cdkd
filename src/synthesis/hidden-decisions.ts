import { displayIdent } from '../utils/display-safe.js';
import { MacroExpansionError } from '../utils/error-handler.js';
import { jsonTextNode } from '../utils/json-text-mark.js';
import { defineOwnKey } from '../utils/own-keys.js';

export const LANGUAGE_EXTENSIONS = 'AWS::LanguageExtensions';

const NO_VALUE = 'AWS::NoValue';
const HANDLE_TYPE = 'AWS::CloudFormation::WaitConditionHandle';
/** Must be sent without a text stand-in: their shape is checked before the transform runs. */
const NO_STAND_IN = new Set(['DeletionPolicy', 'UpdateReplacePolicy', 'UpdatePolicy']);
/** `Fn::Join` and `Fn::Sub` apart, what cdkd resolves itself at deploy. */
const RESOLVED_BY_CDKD = new Set([
  'Fn::FindInMap',
  'Fn::Select',
  'Fn::Split',
  'Fn::Base64',
  'Fn::Cidr',
  'Fn::GetAZs',
]);
/** Of those, what yields text, so its result can be escaped into a JSON string. */
const TEXT_FUNCTIONS = new Set(['Fn::FindInMap', 'Fn::Select', 'Fn::Base64', 'Fn::Join']);
const MAX_JSON_CONDITIONS = 6;

type Bag = Record<string, unknown>;

/** A parameter whose real value the expansion stack does not hold. */
export interface UnsettledParameter {
  /** Set: the template names the stand-in directly, since the parameter's constraints exclude it. */
  text?: string;
  /** The value sent is the one the deploy uses, so what only the transform can evaluate may read it. */
  known?: boolean;
  list?: boolean;
  /** The template declares it `NoEcho`, so CloudFormation's transform leaves what reads it too. */
  noEcho?: boolean;
}

/**
 * `alone`: no other macro reads the template. Otherwise every unsettled parameter is sent as
 * `NoEcho`, which makes the transform leave each function that reads one. `last`: every other
 * macro runs before `AWS::LanguageExtensions` and must see those functions as written.
 */
export type OtherMacros = 'alone' | 'last' | 'before-others';

export interface HiddenDecisions {
  template: unknown;
  /** The values a macro that runs afterwards met a stand-in for. */
  held: ReadonlySet<string>;
  restore<T>(expanded: T): T;
}

function isBag(value: unknown): value is Bag {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const isLoopKey = (key: string): boolean => key.startsWith('Fn::ForEach::');

function intrinsicOf(node: unknown): [string, unknown] | undefined {
  if (!isBag(node)) return undefined;
  const keys = Object.keys(node);
  const name = keys[0];
  if (keys.length !== 1 || name === undefined || isLoopKey(name)) return undefined;
  return name === 'Ref' || name === 'Condition' || name.startsWith('Fn::')
    ? [name, node[name]]
    : undefined;
}

function subNames(text: string): string[] {
  return [...text.matchAll(/\$\{([^!}][^}]*)\}/g)].map((m) => m[1]!.trim());
}

function conditionPattern(key: string): RegExp {
  const parts = key.split(/[$&]\{[^}]*\}/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${parts.join('.+')}$`);
}

interface Scope {
  /** Loop variables that hold a stand-in value. */
  unsettledLoops: ReadonlySet<string>;
  /** Every loop variable in scope. */
  loops: ReadonlySet<string>;
  /** Variables of a loop inside a resource or output: a stash outside that loop cannot read them. */
  innerLoops: ReadonlySet<string>;
  stash: Bag;
  /**
   * Where a parked operand sits. A reference there must not reach CloudFormation as one: the
   * resource may be absent under the stand-in values. `data` holds it as a map, `text` (inside a
   * function the transform evaluates) as a stand-in.
   */
  parked?: 'data' | 'text';
  /** How many JSON documents the node is written into. */
  json: number;
  /** Inside JSON, in a function the transform leaves: CloudFormation inserts its result as it is. */
  raw?: boolean;
  /** The text around holds a value of the stack being deployed. */
  unsettledText?: boolean;
}

const inFunction = (scope: Scope): Scope =>
  scope.parked === undefined ? scope : { ...scope, parked: 'text' };

/**
 * `AWS::LanguageExtensions` picks an `Fn::If` branch, a mapping row or a list member from the
 * values the expansion stack holds. Each such choice that reads a value which is not the deploy's
 * own is swapped for a text stand-in, its operands parked in `Metadata` where the transform still
 * expands them, and put back afterwards for cdkd to resolve.
 */
export function hideUnsettledDecisions(
  template: unknown,
  parameters: ReadonlyMap<string, UnsettledParameter>,
  token: string,
  others: OtherMacros = 'alone'
): HiddenDecisions {
  const held = new Set<string>();
  const unchanged: HiddenDecisions = { template, held, restore: (expanded) => expanded };
  if (!isBag(template)) return unchanged;
  const source = template;
  const sourceConditions = isBag(source['Conditions']) ? source['Conditions'] : {};
  const sourceResources = isBag(source['Resources']) ? source['Resources'] : {};

  const FN = `CdkdFn${token}`;
  /** Stands for `{{resolve:`: CloudFormation looks an SSM one up, in `Metadata` too. */
  const RESOLVE = `cdkdrs${token}:`;
  const masked = (text: string): string => text.replaceAll('{{resolve:', RESOLVE);
  const OPAQUE = `CdkdRaw${token}`;
  let readsOpaque = false;
  const mark = `cdkdhf${token}q`;
  const markPattern = new RegExp(`${mark}(\\d+)x`, 'g');
  const stashKey = `CdkdStash${token}`;
  const outputPrefix = `CdkdOut${token}`;
  const holdsMark = (value: unknown): boolean => (JSON.stringify(value) ?? '').includes(mark);
  /** Stand-ins of a value that is text wherever CloudFormation puts it, as in a JSON document. */
  const plainText = new Set<string>();
  const holdsDecision = (value: unknown): boolean =>
    [...(JSON.stringify(value) ?? '').matchAll(markPattern)].some((m) => !plainText.has(m[1]!));

  const sourceParameters = isBag(source['Parameters']) ? source['Parameters'] : {};
  const namesResource = (target: string, scope: Pick<Scope, 'loops'>): boolean =>
    /^[A-Za-z0-9]+(?:\.[^${}]+)?$/.test(target) &&
    !scope.loops.has(target) &&
    !Object.hasOwn(sourceParameters, target);

  /** The parked entry is a value rather than a function's operands. */
  const WHOLE = '';
  let nextId = 0;
  let touched = false;

  const unsettledName = (name: string, scope: Pick<Scope, 'unsettledLoops'>): boolean =>
    parameters.has(name) ||
    name === 'AWS::StackName' ||
    name === 'AWS::StackId' ||
    scope.unsettledLoops.has(name);

  const unsettledConditions = new Set<string>();
  const unsettledPatterns: RegExp[] = [];
  const conditionUnsettled = (name: unknown): boolean => {
    if (typeof name !== 'string') return unsettledConditions.size + unsettledPatterns.length > 0;
    if (/[$&]\{/.test(name)) return unsettledConditions.size + unsettledPatterns.length > 0;
    return unsettledConditions.has(name) || unsettledPatterns.some((p) => p.test(name));
  };

  const mentions = (node: unknown, scope: Pick<Scope, 'unsettledLoops'>): boolean => {
    if (Array.isArray(node)) return node.some((n) => mentions(n, scope));
    if (!isBag(node)) return false;
    const fn = intrinsicOf(node);
    if (fn !== undefined) {
      const [name, args] = fn;
      if (name === 'Ref' && typeof args === 'string') return unsettledName(args, scope);
      if (name === 'Condition') return conditionUnsettled(args);
      if (name === 'Fn::If' && Array.isArray(args) && conditionUnsettled(args[0])) return true;
      if (name === 'Fn::Sub') {
        const text: unknown = Array.isArray(args) ? args[0] : args;
        const vars: unknown = Array.isArray(args) ? args[1] : undefined;
        const own = isBag(vars) ? vars : {};
        if (
          typeof text === 'string' &&
          subNames(text).some((n) => !Object.hasOwn(own, n) && unsettledName(n, scope))
        ) {
          return true;
        }
        return mentions(vars, scope);
      }
    }
    return Object.values(node).some((n) => mentions(n, scope));
  };

  /**
   * A stand-in the transform must not settle, as it would not settle the function itself: the
   * `NoEcho` parameter beside it makes the text around it stay a function.
   */
  const rawText = (name: string, args: unknown, scope: Scope, path: string): string => {
    readsOpaque = true;
    return `\${${OPAQUE}}${hideText(name, args, scope, path)}`;
  };

  /** Whether the transform leaves `node` for the deploy: it reads a resource or another stack. */
  const readsDeployed = (node: unknown, scope: Scope): boolean => {
    if (Array.isArray(node)) return node.some((n) => readsDeployed(n, scope));
    if (!isBag(node)) return false;
    const fn = intrinsicOf(node);
    if (fn !== undefined) {
      const [name, args] = fn;
      if (['Fn::GetAtt', 'Fn::ImportValue', 'Fn::GetStackOutput'].includes(name)) return true;
      if (name === 'Ref') return typeof args !== 'string' || namesResource(args, scope);
      if (name === 'Fn::Sub') {
        const text: unknown = Array.isArray(args) ? args[0] : args;
        const own: unknown = Array.isArray(args) ? args[1] : undefined;
        if (
          subNames(String(text)).some(
            (n) => !Object.hasOwn(isBag(own) ? own : {}, n) && namesResource(n, scope)
          )
        ) {
          return true;
        }
      }
    }
    return Object.values(node).some((n) => readsDeployed(n, scope));
  };

  /** Collects the unsettled names `node` reads, through its conditions. */
  const namesRead = (node: unknown, found: Set<string>, seen = new Set<string>()): void => {
    const text = JSON.stringify(node) ?? '';
    for (const name of [...parameters.keys(), 'AWS::StackName', 'AWS::StackId']) {
      if (text.includes(`"Ref":${JSON.stringify(name)}`) || text.includes(`\${${name}}`)) {
        found.add(name);
      }
    }
    for (const [name, definition] of Object.entries(sourceConditions)) {
      if (seen.has(name) || !text.includes(JSON.stringify(name))) continue;
      seen.add(name);
      namesRead(definition, found, seen);
    }
  };

  /** CloudFormation's own transform leaves `node` for the deploy, so the other macros see it. */
  const staysInPlace = (node: unknown, scope: Scope): boolean => {
    if (others === 'alone' || scope.parked !== undefined) return false;
    if (others === 'last') return true;
    const read = new Set<string>();
    namesRead(node, read);
    return read.size > 0 && [...read].every((name) => parameters.get(name)?.noEcho === true);
  };

  /** Inside JSON: the transform cannot settle `node`, so its result is not escaped. */
  const leftUnescaped = (node: unknown, scope: Scope): boolean => {
    return readsDeployed(node, scope) || readsNoEcho(node);
  };

  const readsNoEcho = (condition: unknown): boolean => {
    const read = new Set<string>();
    namesRead(condition, read);
    return [...read].some((name) => parameters.get(name)?.noEcho === true);
  };

  const top = { unsettledLoops: new Set<string>() };
  for (let grew = true; grew;) {
    grew = false;
    for (const [name, definition] of Object.entries(sourceConditions)) {
      if (unsettledConditions.has(name) || !mentions(definition, top)) continue;
      unsettledConditions.add(name);
      if (isLoopKey(name)) {
        const collect = (loop: unknown): void => {
          const body: unknown = Array.isArray(loop) ? loop[2] : undefined;
          if (!isBag(body)) return;
          for (const [key, inner] of Object.entries(body)) {
            if (isLoopKey(key)) collect(inner);
            else unsettledPatterns.push(conditionPattern(key));
          }
        };
        collect(definition);
      }
      grew = true;
    }
  }

  const refuse = (what: string, path: string): never => {
    throw new MacroExpansionError(
      `cdkd cannot expand ${displayIdent(path)}: ${what}. ${LANGUAGE_EXTENSIONS} settles it while ` +
        `cdkd expands the template, before that value is known, and would use another one. Pass a ` +
        `literal value from the parent stack to a parameter without NoEcho, or write the result without that function.`
    );
  };

  const unknownListRead = (node: unknown, scope: Scope): string | undefined => {
    if (Array.isArray(node)) return node.map((n) => unknownListRead(n, scope)).find((n) => n);
    const fn = intrinsicOf(node);
    if (fn?.[0] === 'Ref' && typeof fn[1] === 'string') {
      const parameter = parameters.get(fn[1]);
      return parameter?.list === true && parameter.known !== true ? fn[1] : undefined;
    }
    return isBag(node) ? unknownListRead(Object.values(node), scope) : undefined;
  };

  const innerLoopRead = (node: unknown, loops: ReadonlySet<string>): string | undefined => {
    if (loops.size === 0) return undefined;
    const text = JSON.stringify(node) ?? '';
    return [...loops].find(
      (v) => text.includes(`"Ref":${JSON.stringify(v)}`) || new RegExp(`[$&]\\{${v}\\}`).test(text)
    );
  };

  const park = (name: string, args: unknown, scope: Scope, path: string, json = 0): string => {
    const loop = innerLoopRead(args, scope.innerLoops);
    if (loop !== undefined) {
      refuse(`${name} there reads the Fn::ForEach variable ${displayIdent(loop)}`, path);
    }
    touched = true;
    const id = nextId++;
    scope.stash[`i${id}`] = { [FN]: name, args, ...(json > 0 && { json: String(json) }) };
    return `${mark}${id}x`;
  };

  const hide = (
    name: string,
    args: unknown,
    scope: Scope,
    path: string,
    source: unknown
  ): string => {
    if (others === 'before-others') namesRead(source, held);
    return park(name, args, scope, path);
  };

  const hideText = (name: string, args: unknown, scope: Scope, path: string, json = 0): string => {
    const standIn = park(name, args, scope, path, json);
    plainText.add(standIn.slice(mark.length, -1));
    return standIn;
  };

  const substituted = (node: unknown, condition: string, branch: 1 | 2): unknown => {
    if (Array.isArray(node)) return node.map((n) => substituted(n, condition, branch));
    if (!isBag(node)) return node;
    const fn = intrinsicOf(node);
    if (fn?.[0] === 'Fn::If' && Array.isArray(fn[1]) && fn[1][0] === condition) {
      return substituted(fn[1][branch], condition, branch);
    }
    const out: Bag = {};
    for (const [key, value] of Object.entries(node)) {
      defineOwnKey(out, key, substituted(value, condition, branch));
    }
    return out;
  };

  /**
   * The unsettled conditions `node` reads, and those of an `Fn::If` that settles whether the
   * function around it is escaped.
   */
  const conditionsRead = (
    node: unknown,
    scope: Scope,
    inside = false,
    found = new Set<string>()
  ): Set<string> => {
    if (Array.isArray(node)) node.forEach((n) => conditionsRead(n, scope, inside, found));
    else if (isBag(node)) {
      const fn = intrinsicOf(node);
      if (
        fn?.[0] === 'Fn::If' &&
        Array.isArray(fn[1]) &&
        (conditionUnsettled(fn[1][0]) || (inside && leftUnescaped(fn[1].slice(1), scope)))
      ) {
        found.add(String(fn[1][0]));
      }
      const within = inside || (fn !== undefined && fn[0] !== 'Fn::If');
      Object.values(node).forEach((n) => conditionsRead(n, scope, within, found));
    }
    return found;
  };

  /** Only the transform evaluates `name`, so an unsettled `Fn::If` moves outside it. */
  const transformOnly = (name: string, args: unknown, scope: Scope, path: string): unknown => {
    // CloudFormation leaves an `Fn::If` over a NoEcho value in the document.
    const conditions = [...conditionsRead(args, scope)].filter(
      (c) => name !== 'Fn::ToJsonString' || !readsNoEcho(c)
    );
    if (conditions.length > MAX_JSON_CONDITIONS) {
      refuse(`${name} there reads ${conditions.length} conditions that depend on it`, path);
    }
    const condition = conditions[0];
    if (condition !== undefined) {
      touched = true;
      const branches = ([1, 2] as const).map((b) => ({ [name]: substituted(args, condition, b) }));
      return walk({ 'Fn::If': [condition, ...branches] }, scope, path);
    }
    if (name === 'Ref' || name === 'Fn::GetAtt') {
      if (mentions(args, scope)) {
        refuse(`${name} there names its target with a value of the stack being deployed`, path);
      }
      return walk({ [name]: args }, scope, path);
    }
    const list = name === 'Fn::Length' ? unknownListRead(args, scope) : undefined;
    if (list !== undefined) refuse(`${name} there reads parameter ${displayIdent(list)}`, path);
    if (name === 'Fn::Length' && !Array.isArray(args)) {
      if (mentions(args, scope) && intrinsicOf(args)?.[0] !== 'Ref') {
        refuse(`${name} there reads a value of the stack being deployed`, path);
      }
      return { [name]: args };
    }
    const { raw: _raw, ...around } = inFunction(scope);
    const walked = walk(args, { ...around, json: scope.raw === true ? 1 : scope.json + 1 }, path);
    if (name !== 'Fn::Length' && holdsDecision(walked)) {
      refuse(`${name} there holds a function that reads a value of the stack being deployed`, path);
    }
    if (others !== 'last' || scope.json > 0 || name === 'Fn::Length' || !holdsMark(walked)) {
      return { [name]: walked };
    }
    // A function left in place around the document must not settle on the stand-ins in it.
    readsOpaque = true;
    return { 'Fn::Sub': [`\${${OPAQUE}}\${Json}`, { Json: { [name]: walked } }] };
  };

  const loopScope = (loop: unknown[], scope: Scope): Scope => {
    const variable = loop[0];
    if (typeof variable !== 'string') return scope;
    const inner = { ...scope, loops: new Set([...scope.loops, variable]) };
    return !mentions(loop[1], scope) || intrinsicOf(loop[1])?.[0] === 'Ref'
      ? inner
      : { ...inner, unsettledLoops: new Set([...scope.unsettledLoops, variable]) };
  };

  const loopCollection = (collection: unknown, scope: Scope, path: string): unknown => {
    const list = unknownListRead(collection, scope);
    if (list !== undefined) {
      refuse(`its Fn::ForEach collection reads parameter ${displayIdent(list)}`, path);
    }
    if (Array.isArray(collection)) {
      const walked = walk(collection, scope, path);
      if (!holdsMark(walked)) return walked;
    } else if (intrinsicOf(collection)?.[0] === 'Ref' || !mentions(collection, scope)) {
      return collection;
    }
    return refuse('its Fn::ForEach collection reads a value of the stack being deployed', path);
  };

  const walkSub = (args: unknown, scope: Scope, path: string): unknown => {
    const pair = Array.isArray(args);
    const text: unknown = pair ? args[0] : args;
    const vars: unknown = pair ? args[1] : undefined;
    const own = isBag(vars) ? vars : {};
    if (
      typeof text === 'string' &&
      text.includes('{{resolve:') &&
      (scope.parked !== undefined || mentions({ 'Fn::Sub': args }, scope))
    ) {
      touched = true;
    }
    const rewritten =
      typeof text !== 'string'
        ? text
        : masked(text).replace(/\$\{([^!}][^}]*)\}/g, (whole, name: string) => {
            const target = name.trim();
            if (Object.hasOwn(own, target)) return whole;
            if (scope.parked !== undefined && namesResource(target, scope)) {
              const dot = target.indexOf('.');
              const standIn = scope.json > 0 ? rawText : hideText;
              return dot < 0
                ? standIn('Ref', target, scope, path)
                : standIn('Fn::GetAtt', [target.slice(0, dot), target.slice(dot + 1)], scope, path);
            }
            const parameter = parameters.get(target);
            if (escapes(target, scope)) return hideText('Ref', target, scope, path, scope.json);
            if (parameter?.text === undefined || others !== 'alone') {
              return whole;
            }
            touched = true;
            return parameter.text;
          });
    return pair ? [rewritten, ...args.slice(1).map((a) => walk(a, scope, path))] : rewritten;
  };

  /** Not a list, and not a mapping's number or boolean, which JSON writes without quotes. */
  const yieldsText = (name: string, args: unknown): boolean => {
    if (!TEXT_FUNCTIONS.has(name)) return false;
    if (name !== 'Fn::FindInMap') return true;
    const map: unknown = Array.isArray(args) ? args[0] : undefined;
    const rows = isBag(source['Mappings']) ? source['Mappings'][String(map)] : undefined;
    return (
      typeof map === 'string' &&
      isBag(rows) &&
      Object.values(rows).every(
        (row) => isBag(row) && Object.values(row).every((value) => typeof value === 'string')
      )
    );
  };

  /** A parameter the transform would escape into the JSON text around it. */
  const escapes = (name: string, scope: Scope): boolean => {
    const parameter = parameters.get(name);
    return (
      scope.json > 0 &&
      scope.raw !== true &&
      parameter !== undefined &&
      parameter.noEcho !== true &&
      parameter.list !== true
    );
  };

  /** Whether walking `node` swaps a whole function, rather than only the name of a value. */
  const holdsFunctionDecision = (node: unknown, scope: Scope): boolean => {
    if (Array.isArray(node)) return node.some((n) => holdsFunctionDecision(n, scope));
    if (!isBag(node) || !mentions(node, scope)) return false;
    const name = intrinsicOf(node)?.[0];
    if (name !== undefined && !['Ref', 'Fn::Sub', 'Fn::Join'].includes(name)) return true;
    return Object.values(node).some((n) => holdsFunctionDecision(n, scope));
  };

  const walk = (node: unknown, scope: Scope, path: string): unknown => {
    if (Array.isArray(node)) return node.map((n, i) => walk(n, scope, `${path}[${i}]`));
    if (typeof node === 'string' && node.includes('{{resolve:')) {
      if (scope.parked !== undefined || scope.unsettledText === true) touched = true;
      return masked(node);
    }
    if (!isBag(node)) return node;
    const fn = intrinsicOf(node);
    if (fn !== undefined) {
      const [name, args] = fn;
      if (name === 'Fn::Transform') return node;
      const reference = name === 'Ref' || name === 'Fn::GetAtt';
      if (reference && typeof args !== 'string' && mentions(args, scope)) {
        return transformOnly(name, args, scope, path);
      }
      if (name === 'Ref' && typeof args === 'string') {
        if (escapes(args, scope)) return hideText(name, args, scope, path, scope.json);
        const parameter = parameters.get(args);
        if (scope.json > 0 && parameter?.list === true && parameter.known !== true) {
          refuse(`Fn::ToJsonString there reads parameter ${displayIdent(args)}`, path);
        }
        if (parameter?.text !== undefined && others === 'alone') {
          // A list has no text form inside a JSON document; a known one is sent as it is.
          if (scope.json > 0 && parameter.list === true) return node;
          touched = true;
          return parameter.text;
        }
        // The transform would drop the operand itself.
        if (args === NO_VALUE) return scope.parked === 'data' ? { [FN]: 'Ref', args } : node;
        if (!namesResource(args, scope)) return node;
      }
      const { raw: _raw, ...around } = scope;
      const data: Scope = { ...around, parked: 'data', json: 0 };
      if (reference) {
        if (scope.parked === undefined) return node;
        return scope.parked === 'data'
          ? { [FN]: name, args: walk(args, data, path) }
          : scope.json > 0
            ? { 'Fn::Sub': rawText(name, walk(args, data, path), scope, path) }
            : hideText(name, walk(args, data, path), scope, path);
      }
      if (
        scope.json > 0 &&
        scope.raw !== true &&
        !['Fn::If', 'Fn::Length'].includes(name) &&
        mentions(node, scope) &&
        leftUnescaped(node, scope)
      ) {
        return walk(node, { ...scope, raw: true }, path);
      }
      if (name === 'Fn::Sub') return { [name]: walkSub(args, inFunction(scope), path) };
      if (name === 'Fn::ToJsonString' || name === 'Fn::Length') {
        return mentions(args, scope) || scope.parked !== undefined
          ? transformOnly(name, args, scope, path)
          : node;
      }
      if (name === 'Fn::If' && Array.isArray(args) && conditionUnsettled(args[0])) {
        if (scope.json === 0 && staysInPlace(node, scope)) {
          return { [name]: [args[0], ...args.slice(1).map((a) => walk(a, scope, path))] };
        }
        const branches = args.slice(1).map((a, i) => walk(a, data, `${path}.Fn::If[${i + 1}]`));
        if (scope.json > 0 && readsNoEcho(args[0])) {
          return { 'Fn::Sub': rawText(name, [args[0], ...branches], scope, path) };
        }
        return hide(name, [args[0], ...branches], scope, path, node);
      }
      if (name === 'Fn::If') return { [name]: walk(args, scope, path) };
      if (scope.json > 0 && !mentions(node, scope) && !readsDeployed(node, scope)) {
        const text = JSON.stringify(node);
        if (!text.includes('{{resolve:')) return node;
        touched = true;
        return JSON.parse(masked(text)) as unknown;
      }
      if (scope.parked === 'data') return { [FN]: name, args: walk(args, data, path) };
      const decides = mentions(node, scope);
      if (scope.parked === 'text' && !decides && readsDeployed(node, scope)) {
        const inner = walk(args, data, path);
        return scope.json > 0
          ? { 'Fn::Sub': rawText(name, inner, scope, path) }
          : hideText(name, inner, scope, path);
      }
      const joinHolds =
        name === 'Fn::Join' &&
        decides &&
        (scope.parked === 'text' ||
          !Array.isArray(args) ||
          !Array.isArray(args[1]) ||
          holdsFunctionDecision(args, scope));
      if ((RESOLVED_BY_CDKD.has(name) && decides) || joinHolds) {
        if (scope.json > 0 && yieldsText(name, args)) {
          const inner = walk(args, data, path);
          return scope.raw === true
            ? { 'Fn::Sub': rawText(name, inner, scope, path) }
            : hideText(name, inner, scope, path, scope.json);
        }
        if (scope.json === 0 && staysInPlace(node, scope)) {
          return { [name]: walk(args, scope, path) };
        }
        return hide(name, walk(args, data, path), scope, path, node);
      }
      const inner = { ...inFunction(scope), unsettledText: decides };
      return { [name]: walk(args, inner, path) };
    }
    const out: Bag = {};
    for (const [key, value] of Object.entries(node)) {
      const at = `${path}.${key}`;
      if (isLoopKey(key) && Array.isArray(value)) {
        const inner = loopScope(value, scope);
        const innerLoops = new Set([...scope.innerLoops, String(value[0])]);
        defineOwnKey(out, key, [
          value[0],
          loopCollection(value[1], scope, at),
          ...value.slice(2).map((v) => walk(v, { ...inner, innerLoops }, at)),
        ]);
      } else {
        defineOwnKey(out, key, key === 'Fn::Transform' ? value : walk(value, scope, at));
      }
    }
    return out;
  };

  const newScope = (stash: Bag, unsettledLoops: ReadonlySet<string>): Scope => ({
    unsettledLoops,
    loops: new Set(),
    innerLoops: new Set(),
    stash,
    json: 0,
  });

  const sharedStash: Bag = {};
  /** Attributes left out of a resource, by logical id. */
  const leftOut = new Map<string, Bag>();

  const hideResource = (key: string, resource: unknown, scope: Scope, owned: boolean): unknown => {
    if (!isBag(resource)) return resource;
    const stash: Bag = owned ? {} : sharedStash;
    const own = { ...scope, stash };
    const out: Bag = {};
    const left: Bag = {};
    for (const [attribute, value] of Object.entries(resource)) {
      const at = `Resources.${key}.${attribute}`;
      const walked = walk(value, own, at);
      if (NO_STAND_IN.has(attribute) && (holdsMark(walked) || mentions(value, scope))) {
        left[attribute] =
          typeof walked === 'string' && walked.startsWith(mark)
            ? walked
            : park(WHOLE, walk(value, { ...own, parked: 'data' }, at), own, at);
      } else {
        defineOwnKey(out, attribute, walked);
      }
    }
    const hasLeft = Object.keys(left).length > 0;
    if (!owned) {
      if (hasLeft) leftOut.set(key, left);
      return out;
    }
    if (hasLeft) stash['left'] = left;
    if (Object.keys(stash).length > 0) {
      const metadata = out['Metadata'];
      if (metadata === undefined) stash['bare'] = 'yes';
      const plain = isBag(metadata) && intrinsicOf(metadata) === undefined;
      if (metadata !== undefined && !plain) stash['metadata'] = metadata;
      out['Metadata'] = { ...(plain && metadata), [stashKey]: stash };
    }
    return out;
  };

  const hideOutput = (key: string, output: unknown, scope: Scope): unknown =>
    walk(output, scope, `Outputs.${key}`);

  /** Returns the loop and, for outputs, a twin loop of handles that carries each one's stash. */
  const hideLoop = (
    key: string,
    loop: unknown,
    scope: Scope,
    outputs: boolean
  ): { loop: unknown; twin?: unknown } => {
    if (!Array.isArray(loop) || !isBag(loop[2])) return { loop };
    const at = `${outputs ? 'Outputs' : 'Resources'}.${key}`;
    const collection = loopCollection(loop[1], scope, at);
    const inner = loopScope(loop, scope);
    const body: Bag = {};
    const twinBody: Bag = {};
    for (const [itemKey, item] of Object.entries(loop[2])) {
      if (isLoopKey(itemKey)) {
        const nested = hideLoop(itemKey, item, inner, outputs);
        body[itemKey] = nested.loop;
        if (nested.twin !== undefined) {
          twinBody[`Fn::ForEach::${outputPrefix}${itemKey.slice(13)}`] = nested.twin;
        }
      } else if (outputs) {
        const stash: Bag = {};
        body[itemKey] = hideOutput(itemKey, item, { ...inner, stash });
        if (Object.keys(stash).length > 0) {
          twinBody[`${outputPrefix}${itemKey}`] = {
            Type: HANDLE_TYPE,
            Metadata: { [stashKey]: stash },
          };
        }
      } else {
        body[itemKey] = hideResource(itemKey, item, inner, true);
      }
    }
    const rebuild = (b: Bag): unknown => [loop[0], collection, b, ...loop.slice(3)];
    return {
      loop: rebuild(body),
      ...(Object.keys(twinBody).length > 0 && { twin: rebuild(twinBody) }),
    };
  };

  const restoredConditions = new Map<string, unknown>();
  const hideCondition = (name: string, definition: unknown): unknown => {
    if (others === 'last') return definition;
    const stash: Bag = {};
    const walked = walk(definition, newScope(stash, new Set()), `Conditions.${name}`);
    if (Object.keys(stash).length === 0) return walked;
    const text = JSON.stringify(definition);
    if (isLoopKey(name) || /"Fn::(?:Length|ToJsonString|ForEach::[^"]*)":/.test(text)) {
      refuse(
        'it combines a function with a value of the stack being deployed',
        `Conditions.${name}`
      );
    }
    restoredConditions.set(name, definition);
    return { 'Fn::Equals': ['cdkd', 'cdkd'] };
  };

  const unmasked = (node: unknown): unknown =>
    JSON.parse(JSON.stringify(node).replaceAll(RESOLVE, '{{resolve:')) as unknown;

  const sent: Bag = { ...source };
  const extraResources: Bag = {};
  if (isBag(source['Conditions'])) {
    const conditions: Bag = {};
    for (const [name, definition] of Object.entries(sourceConditions)) {
      defineOwnKey(conditions, name, hideCondition(name, definition));
    }
    sent['Conditions'] = conditions;
  }
  if (isBag(source['Resources'])) {
    const resources: Bag = {};
    const scope = newScope(sharedStash, new Set());
    for (const [key, resource] of Object.entries(sourceResources)) {
      defineOwnKey(
        resources,
        key,
        isLoopKey(key)
          ? hideLoop(key, resource, scope, false).loop
          : key === 'Fn::Transform'
            ? resource
            : hideResource(key, resource, scope, false)
      );
    }
    sent['Resources'] = resources;
  }
  if (isBag(source['Outputs'])) {
    const outputs: Bag = {};
    const scope = newScope(sharedStash, new Set());
    for (const [key, output] of Object.entries(source['Outputs'])) {
      if (isLoopKey(key)) {
        const { loop, twin } = hideLoop(key, output, scope, true);
        defineOwnKey(outputs, key, loop);
        if (twin !== undefined)
          extraResources[`Fn::ForEach::${outputPrefix}${key.slice(13)}`] = twin;
      } else {
        defineOwnKey(
          outputs,
          key,
          key === 'Fn::Transform' ? output : hideOutput(key, output, scope)
        );
      }
    }
    sent['Outputs'] = outputs;
  }
  if (!touched) return unchanged;
  if (readsOpaque) {
    sent['Parameters'] = {
      ...sourceParameters,
      [OPAQUE]: { Type: 'String', NoEcho: true, Default: 'x' },
    };
  }
  if (Object.keys(sharedStash).length > 0) {
    extraResources[stashKey] = { Type: HANDLE_TYPE, Metadata: { [stashKey]: sharedStash } };
  }
  if (Object.keys(extraResources).length > 0) {
    sent['Resources'] = { ...(sent['Resources'] as Bag | undefined), ...extraResources };
  }

  const lost = (path: string): never => {
    throw new MacroExpansionError(
      `Macro expansion did not return the operands of a function cdkd kept out of it at ` +
        `${displayIdent(path)}, so cdkd cannot put the function back. Resolve that function without ` +
        `reading a parameter, AWS::StackName or AWS::StackId, or drop the transform.`
    );
  };

  const restoreNode = (node: unknown, stash: Bag, path: string): unknown => {
    if (typeof node === 'string') return restoreText(node, stash, path);
    if (Array.isArray(node)) return node.map((n, i) => restoreNode(n, stash, `${path}[${i}]`));
    if (!isBag(node)) return node;
    if (typeof node[FN] === 'string' && Object.hasOwn(node, 'args')) {
      const args = restoreNode(node['args'], stash, path);
      if (node[FN] === WHOLE) return args;
      const whole = { [node[FN]]: args };
      return typeof node['json'] === 'string' ? jsonTextNode(whole, Number(node['json'])) : whole;
    }
    const sub = intrinsicOf(node);
    if (sub?.[0] === 'Fn::Sub') return { 'Fn::Sub': restoreSub(sub[1], stash, path) };
    const out: Bag = {};
    for (const [key, value] of Object.entries(node)) {
      if (key.includes(mark)) lost(path);
      defineOwnKey(out, key, restoreNode(value, stash, `${path}.${key}`));
    }
    return out;
  };

  const parked = (id: string, stash: Bag, path: string): unknown => {
    const entry = Object.hasOwn(stash, `i${id}`) ? stash[`i${id}`] : undefined;
    if (!isBag(entry) || typeof entry[FN] !== 'string') return lost(path);
    const args = entry['args'];
    if (
      entry[FN] === 'Fn::If' &&
      !(Array.isArray(args) && args.length === 3 && !/[$&]\{/.test(String(args[0])))
    ) {
      return lost(path);
    }
    return restoreNode(entry, stash, path);
  };

  const restoreText = (text: string, stash: Bag, path: string): unknown => {
    const pieces: unknown[] = [];
    let last = 0;
    for (const hit of text.matchAll(markPattern)) {
      if (hit.index > last) pieces.push(text.slice(last, hit.index));
      pieces.push(parked(hit[1]!, stash, path));
      last = hit.index + hit[0].length;
    }
    if (pieces.length === 0) return text;
    if (last < text.length) pieces.push(text.slice(last));
    return pieces.length === 1 ? pieces[0] : { 'Fn::Join': ['', pieces] };
  };

  const restoreSub = (args: unknown, stash: Bag, path: string): unknown => {
    const written: unknown = Array.isArray(args) ? args[0] : args;
    const text = typeof written === 'string' ? written.replaceAll(`\${${OPAQUE}}`, '') : written;
    const given: unknown = Array.isArray(args) ? args[1] : undefined;
    const vars = isBag(given) ? (restoreNode(given, stash, path) as Bag) : {};
    if (typeof text !== 'string' || !text.includes(mark)) {
      return Array.isArray(args) ? [text, ...(given === undefined ? [] : [vars])] : text;
    }
    const rewritten = text.replace(markPattern, (_whole, id: string) => {
      vars[`CdkdPart${id}`] = parked(id, stash, path);
      return `\${CdkdPart${id}}`;
    });
    return [rewritten, vars];
  };

  const restore = <T>(expanded: T): T => {
    if (!isBag(expanded)) return expanded;
    const out: Bag = { ...expanded };
    if (isBag(out['Parameters']) && Object.hasOwn(out['Parameters'], OPAQUE)) {
      const { [OPAQUE]: _opaque, ...own } = out['Parameters'];
      out['Parameters'] = own;
    }
    const resources = isBag(expanded['Resources']) ? expanded['Resources'] : {};
    const stashOf = (resource: unknown): Bag => {
      const metadata = isBag(resource) ? resource['Metadata'] : undefined;
      const stash = isBag(metadata) ? metadata[stashKey] : undefined;
      return isBag(stash) ? stash : {};
    };
    const shared = Object.hasOwn(resources, stashKey) ? stashOf(resources[stashKey]) : {};

    const restored: Bag = {};
    for (const [key, resource] of Object.entries(resources)) {
      if (key === stashKey || key.startsWith(outputPrefix)) continue;
      const own = stashOf(resource);
      const stash = { ...shared, ...own };
      let body: unknown = resource;
      if (isBag(resource) && Object.keys(own).length > 0) {
        const { [stashKey]: _stash, ...metadata } = resource['Metadata'] as Bag;
        const { Metadata: _metadata, ...rest } = resource;
        body = {
          ...rest,
          ...(own['bare'] !== 'yes' && { Metadata: own['metadata'] ?? metadata }),
        };
      }
      const left = leftOut.get(key) ?? own['left'];
      defineOwnKey(
        restored,
        key,
        restoreNode(isBag(left) ? { ...(body as Bag), ...left } : body, stash, `Resources.${key}`)
      );
    }
    if (isBag(expanded['Resources'])) out['Resources'] = restored;

    if (isBag(expanded['Outputs'])) {
      const outputs: Bag = {};
      for (const [key, output] of Object.entries(expanded['Outputs'])) {
        const twin = `${outputPrefix}${key}`;
        const own = Object.hasOwn(resources, twin) ? stashOf(resources[twin]) : {};
        defineOwnKey(outputs, key, restoreNode(output, { ...shared, ...own }, `Outputs.${key}`));
      }
      out['Outputs'] = outputs;
    }
    if (restoredConditions.size > 0) {
      const conditions: Bag = {};
      for (const [name, definition] of Object.entries(
        isBag(expanded['Conditions']) ? expanded['Conditions'] : {}
      )) {
        defineOwnKey(conditions, name, restoredConditions.get(name) ?? definition);
      }
      out['Conditions'] = conditions;
    }
    for (const [section, value] of Object.entries(out)) {
      if (JSON.stringify(value)?.includes(RESOLVE)) out[section] = unmasked(value);
    }
    for (const [section, value] of Object.entries(out))
      if (holdsMark(value) || JSON.stringify(value)?.includes(FN)) lost(section);
    return out as T;
  };

  return { template: sent, held, restore };
}
