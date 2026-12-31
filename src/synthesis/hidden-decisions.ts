import { displayIdent } from '../utils/display-safe.js';
import { MacroExpansionError } from '../utils/error-handler.js';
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
const MAX_JSON_CONDITIONS = 6;

type Bag = Record<string, unknown>;

/** A parameter whose real value the expansion stack does not hold. */
export interface UnsettledParameter {
  /** Set: the template names the stand-in directly, since the parameter's constraints exclude it. */
  text?: string;
  /** The value sent is the one the deploy uses, so what only the transform can evaluate may read it. */
  known?: boolean;
  list?: boolean;
}

export interface HiddenDecisions {
  template: unknown;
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
  json: boolean;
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
  token: string
): HiddenDecisions {
  const unchanged: HiddenDecisions = { template, restore: (expanded) => expanded };
  if (!isBag(template)) return unchanged;
  const source = template;
  const sourceConditions = isBag(source['Conditions']) ? source['Conditions'] : {};
  const sourceResources = isBag(source['Resources']) ? source['Resources'] : {};

  const FN = `CdkdFn${token}`;
  /** Stands for `{{resolve:`: CloudFormation looks an SSM one up, in `Metadata` too. */
  const RESOLVE = `cdkdrs${token}:`;
  const masked = (text: string): string => text.replaceAll('{{resolve:', RESOLVE);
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

  const hide = (name: string, args: unknown, scope: Scope, path: string): string => {
    const loop = innerLoopRead(args, scope.innerLoops);
    if (loop !== undefined) {
      refuse(`${name} there reads the Fn::ForEach variable ${displayIdent(loop)}`, path);
    }
    touched = true;
    const id = nextId++;
    scope.stash[`i${id}`] = { [FN]: name, args };
    return `${mark}${id}x`;
  };

  const hideText = (name: string, args: unknown, scope: Scope, path: string): string => {
    const standIn = hide(name, args, scope, path);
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

  const conditionsRead = (node: unknown, found = new Set<string>()): Set<string> => {
    if (Array.isArray(node)) node.forEach((n) => conditionsRead(n, found));
    else if (isBag(node)) {
      const fn = intrinsicOf(node);
      if (fn?.[0] === 'Fn::If' && Array.isArray(fn[1]) && conditionUnsettled(fn[1][0])) {
        found.add(String(fn[1][0]));
      }
      Object.values(node).forEach((n) => conditionsRead(n, found));
    }
    return found;
  };

  /** Only the transform evaluates `name`, so an unsettled `Fn::If` moves outside it. */
  const transformOnly = (name: string, args: unknown, scope: Scope, path: string): unknown => {
    const conditions = [...conditionsRead(args)];
    if (conditions.length > MAX_JSON_CONDITIONS) {
      refuse(`${name} there reads ${conditions.length} conditions that depend on it`, path);
    }
    const condition = conditions[0];
    if (condition !== undefined) {
      const branches = ([1, 2] as const).map((b) => ({ [name]: substituted(args, condition, b) }));
      return walk({ 'Fn::If': [condition, ...branches] }, scope, path);
    }
    if (name === 'Ref' || name === 'Fn::GetAtt') {
      if (mentions(args, scope)) {
        refuse(`${name} there names its target with a value of the stack being deployed`, path);
      }
      return walk({ [name]: args }, scope, path);
    }
    const list = unknownListRead(args, scope);
    if (list !== undefined) refuse(`${name} there reads parameter ${displayIdent(list)}`, path);
    if (name === 'Fn::Length' && !Array.isArray(args)) {
      if (mentions(args, scope) && intrinsicOf(args)?.[0] !== 'Ref') {
        refuse(`${name} there reads a value of the stack being deployed`, path);
      }
      return { [name]: args };
    }
    const walked = walk(args, { ...inFunction(scope), json: true }, path);
    if (name !== 'Fn::Length' && holdsDecision(walked)) {
      refuse(`${name} there holds a function that reads a value of the stack being deployed`, path);
    }
    return { [name]: walked };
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
              return dot < 0
                ? hideText('Ref', target, scope, path)
                : hideText(
                    'Fn::GetAtt',
                    [target.slice(0, dot), target.slice(dot + 1)],
                    scope,
                    path
                  );
            }
            const parameter = parameters.get(target);
            if (parameter?.text === undefined) {
              return whole;
            }
            touched = true;
            return parameter.text;
          });
    return pair ? [rewritten, ...args.slice(1).map((a) => walk(a, scope, path))] : rewritten;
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
        const parameter = parameters.get(args);
        if (parameter?.text !== undefined) {
          // A list has no text form inside a JSON document; a known one is sent as it is.
          if (scope.json && parameter.list === true) return node;
          touched = true;
          return parameter.text;
        }
        // The transform would drop the operand itself.
        if (args === NO_VALUE) return scope.parked === 'data' ? { [FN]: 'Ref', args } : node;
        if (!namesResource(args, scope)) return node;
      }
      const data: Scope = { ...scope, parked: 'data', json: false };
      if (reference) {
        if (scope.parked === undefined) return node;
        return scope.parked === 'data'
          ? { [FN]: name, args: walk(args, data, path) }
          : hideText(name, walk(args, data, path), scope, path);
      }
      if (name === 'Fn::Sub') return { [name]: walkSub(args, inFunction(scope), path) };
      if (name === 'Fn::ToJsonString' || name === 'Fn::Length') {
        return mentions(args, scope) || scope.parked !== undefined
          ? transformOnly(name, args, scope, path)
          : node;
      }
      if (name === 'Fn::If' && Array.isArray(args) && conditionUnsettled(args[0])) {
        const branches = args.slice(1).map((a, i) => walk(a, data, `${path}.Fn::If[${i + 1}]`));
        return hide(name, [args[0], ...branches], scope, path);
      }
      if (name === 'Fn::If') return { [name]: walk(args, scope, path) };
      if (scope.json && !mentions(node, scope) && !readsDeployed(node, scope)) {
        const text = JSON.stringify(node);
        if (!text.includes('{{resolve:')) return node;
        touched = true;
        return JSON.parse(masked(text)) as unknown;
      }
      if (scope.parked === 'data') return { [FN]: name, args: walk(args, data, path) };
      const decides = mentions(node, scope);
      if (scope.parked === 'text' && !decides && readsDeployed(node, scope)) {
        return hideText(name, walk(args, data, path), scope, path);
      }
      const joinHolds =
        name === 'Fn::Join' &&
        decides &&
        (scope.parked === 'text' ||
          !Array.isArray(args) ||
          !Array.isArray(args[1]) ||
          holdsFunctionDecision(args, scope));
      if ((RESOLVED_BY_CDKD.has(name) && decides) || joinHolds) {
        return hide(name, walk(args, data, path), scope, path);
      }
      const inner = { ...inFunction(scope), json: false, unsettledText: decides };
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
    json: false,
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
            : hide(WHOLE, walk(value, { ...own, parked: 'data' }, at), own, at);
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
      return node[FN] === WHOLE ? args : { [node[FN]]: args };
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
    const text: unknown = Array.isArray(args) ? args[0] : args;
    const given: unknown = Array.isArray(args) ? args[1] : undefined;
    const vars = isBag(given) ? (restoreNode(given, stash, path) as Bag) : {};
    if (typeof text !== 'string' || !text.includes(mark)) {
      return Array.isArray(args) ? [text, ...(given === undefined ? [] : [vars])] : args;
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

  return { template: sent, restore };
}
