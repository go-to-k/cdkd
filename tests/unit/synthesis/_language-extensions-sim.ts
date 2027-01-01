/**
 * What `AWS::LanguageExtensions` does to a template, for the functions cdkd's fixtures use.
 * Measured on us-east-1: NoValue is `null` in a JSON document and counts in `Fn::Length`; a
 * function over a resource stays, and a JSON document holding one becomes an `Fn::Sub`; a reference
 * to a resource whose condition is false fails the change set wherever it stands, and so does an
 * SSM dynamic reference to a parameter that does not exist (here: any not under `/there/`). What
 * reads a `NoEcho` parameter stays too, an `Fn::If` included unless its condition settles by the
 * members of an `Fn::Or` / `Fn::And` that stand before the one that reads it.
 */
import { escapeJsonText, jsonTextDepth } from '../../../src/utils/json-text-mark.js';

type Bag = Record<string, unknown>;

export interface SimEnv {
  values: Record<string, unknown>;
  /** Leave what only a deploy knows; `false` is the final evaluation, where every value is text. */
  transform: boolean;
  /** Appended to what a resource answers, so that text can need escaping. */
  suffix?: string;
}

const DROP = Symbol('AWS::NoValue');
const FUNCTIONS = /"(?:Ref|Fn::[A-Za-z]+)":/;
const isBag = (v: unknown): v is Bag => v !== null && typeof v === 'object' && !Array.isArray(v);

export function simulate(template: Bag, env: SimEnv): Bag {
  const conditions: Bag = Object.fromEntries(
    Object.entries((template['Conditions'] ?? {}) as Bag).filter(([k]) => !k.startsWith('Fn::ForEach::'))
  );
  /** Runs before any condition is read: `Conditions` precedes `Resources` in every fixture. */
  const expandConditions = (loop: unknown): void => {
    const [variable, collection, body] = loop as [string, unknown, Bag];
    for (const item of settle(collection, {}) as string[]) {
      for (const [k, v] of Object.entries(body)) {
        conditions[k.replaceAll(`\${${variable}}`, item)] = JSON.parse(
          JSON.stringify(v).replaceAll(`{"Ref":"${variable}"}`, JSON.stringify(item))
        );
      }
    }
  };
  const secret = new Set(
    Object.entries((template['Parameters'] ?? {}) as Record<string, Bag>).flatMap(([k, p]) =>
      env.transform && p['NoEcho'] === true ? [k] : []
    )
  );
  const readsSecret = (node: unknown): boolean => {
    const text = JSON.stringify(node) ?? '';
    if ([...secret].some((s) => text.includes(`{"Ref":"${s}"}`) || text.includes(`\${${s}}`))) return true;
    return Object.entries(conditions).some(([k, v]) => v !== node && (text.includes(`"Condition":"${k}"`) || text === JSON.stringify(k)) && readsSecret(v));
  };
  const mappings = (template['Mappings'] ?? {}) as Record<string, Record<string, Bag>>;

  const verdict = (name: string): boolean => {
    if (!Object.hasOwn(conditions, name)) throw new Error(`no condition ${name}`);
    return test(conditions[name], {});
  };
  const test = (node: unknown, loops: Bag): boolean => {
    const [fn, args] = Object.entries(node as Bag)[0]!;
    if (fn === 'Condition') return verdict(args as string);
    const list = args as unknown[];
    if (fn === 'Fn::Equals') {
      const [a, b] = list.map((x) => JSON.stringify(settle(x, loops)));
      return a === b;
    }
    if (fn === 'Fn::Not') return !test(list[0], loops);
    if (fn === 'Fn::And') return list.every((x) => test(x, loops));
    if (fn === 'Fn::Or') return list.some((x) => test(x, loops));
    throw new Error(`condition function ${fn}`);
  };
  /** `undefined` once it meets a member it does not know, left to right. */
  const settled = (node: unknown): boolean | undefined => {
    const [fn, args] = Object.entries(node as Bag)[0]!;
    if (fn === 'Condition') return settled(conditions[args as string]);
    if (fn === 'Fn::Equals') return readsSecret(node) ? undefined : test(node, {});
    const list = args as unknown[];
    if (fn === 'Fn::Not') {
      const inner = settled(list[0]);
      return inner === undefined ? undefined : !inner;
    }
    for (const member of list) {
      const value = settled(member);
      if (value === undefined || value === (fn === 'Fn::Or')) return value;
    }
    return fn === 'Fn::And';
  };
  const known = (name: string, loops: Bag): boolean =>
    Object.hasOwn(loops, name) || (Object.hasOwn(env.values, name) && !secret.has(name));
  const lookup = (name: string, loops: Bag): unknown =>
    Object.hasOwn(loops, name) ? loops[name] : env.values[name];
  /** Settled arguments still holding a function: the deploy evaluates it. */
  const open = (value: unknown): boolean => env.transform && FUNCTIONS.test(JSON.stringify(value) ?? '');
  const text = (value: unknown): string => {
    if (typeof value !== 'string' && typeof value !== 'number') {
      throw new Error(`not text: ${JSON.stringify(value)}`);
    }
    return String(value);
  };

  const isReference = (v: unknown): boolean =>
    isBag(v) && Object.keys(v).length === 1 && FUNCTIONS.test(JSON.stringify(v)) && /^(?:Ref$|Fn::)/.test(Object.keys(v)[0]!);
  const document = (args: unknown, loops: Bag): unknown => {
    const vars: Bag = {};
    const plain = (node: unknown): unknown => {
      if (Array.isArray(node)) return node.map(plain);
      if (!isBag(node)) return node;
      const key = Object.keys(node)[0];
      if (Object.keys(node).length === 1 && (key === 'Ref' || key?.startsWith('Fn::'))) {
        const value = settle(node, loops);
        if (value === DROP) return null;
        if (!isReference(value)) return value;
        const name = `v${Object.keys(vars).length}`;
        vars[name] = value;
        return `\${${name}}`;
      }
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, plain(v)]));
    };
    const json = JSON.stringify(plain(args));
    return Object.keys(vars).length === 0 ? json : { 'Fn::Sub': [json, vars] };
  };

  const settle = (node: unknown, loops: Bag): unknown => {
    if (Array.isArray(node)) return node.map((n) => settle(n, loops)).filter((n) => n !== DROP);
    if (!isBag(node)) return node;
    const keys = Object.keys(node);
    const fn = keys.length === 1 ? keys[0]! : '';
    const args = node[fn];
    const list = args as unknown[];
    switch (fn) {
      case 'Ref': {
        if (args === 'AWS::NoValue') return DROP;
        const target = settle(args, loops) as string;
        if (known(target, loops)) return lookup(target, loops);
        return env.transform ? { Ref: target } : `id-${target}${env.suffix ?? ''}`;
      }
      case 'Fn::GetAtt':
        if (typeof args === 'string') return env.transform ? node : `att-${args}${env.suffix ?? ''}`;
        return env.transform ? { [fn]: settle(args, loops) } : `att-${(settle(args, loops) as string[]).join('.')}${env.suffix ?? ''}`;
      case 'Fn::Sub': {
        const vars = isBag(list[1]) && Array.isArray(args) ? (settle(list[1], loops) as Bag) : {};
        const names = [...String(Array.isArray(args) ? args[0] : args).matchAll(/\$\{([^}]+)\}/g)].map((m) => m[1]!);
        if (env.transform && (open(vars) || names.some((n) => !Object.hasOwn(vars, n) && !known(n, loops)))) {
          const filled = String(Array.isArray(args) ? args[0] : args).replace(/\$\{([^}]+)\}/g, (w, n) =>
            !Object.hasOwn(vars, n) && known(n, loops) ? text(lookup(n, loops)) : w
          );
          return { [fn]: Array.isArray(args) ? [filled, vars] : filled };
        }
        const read = (n: string): unknown =>
          known(n, loops) ? lookup(n, loops) : `${n.includes('.') ? 'att' : 'id'}-${n}${env.suffix ?? ''}`;
        return String(Array.isArray(args) ? args[0] : args).replace(/\$\{([^}]+)\}/g, (_w, n) =>
          escapeJsonText(text(Object.hasOwn(vars, n) ? vars[n] : read(n)), jsonTextDepth(n))
        );
      }
      case 'Fn::Join': {
        const members = settle(list[1], loops);
        if (open(members)) return { [fn]: [list[0], members] };
        return (members as unknown[]).map(text).join(list[0] as string);
      }
      case 'Fn::If':
        if (readsSecret(list[0]) && settled({ Condition: list[0] }) === undefined) return { [fn]: [list[0], ...list.slice(1).map((v) => settle(v, loops))] };
        return settle(verdict(list[0] as string) ? list[1] : list[2], loops);
      case 'Fn::Select':
      {
        const [index, from] = [settle(list[0], loops), settle(list[1], loops)];
        if (open([index, from])) return { [fn]: [index, from] };
        return (from as unknown[])[Number(index)];
      }
      case 'Fn::Split':
      {
        const from = settle(list[1], loops);
        return open(from) ? { [fn]: [list[0], from] } : text(from).split(list[0] as string);
      }
      case 'Fn::Base64':
      {
        const from = settle(args, loops);
        return open(from) ? { [fn]: from } : Buffer.from(text(from)).toString('base64');
      }
      case 'Fn::Length':
        return Array.isArray(args) ? args.length : (settle(args, loops) as unknown[]).length;
      case 'Fn::ToJsonString':
        return document(args, loops);
      case 'Fn::FindInMap': {
        const [map, a, b, options] = list;
        if (open([settle(a, loops), settle(b, loops)])) return { [fn]: list };
        const row = mappings[map as string]?.[text(settle(a, loops))];
        const found = row?.[text(settle(b, loops))];
        if (found !== undefined) return found;
        if (!isBag(options)) throw new Error('FindInMap: no such key');
        return settle(options['DefaultValue'], loops);
      }
    }
    const out: Bag = {};
    for (const [key, value] of Object.entries(node)) {
      if (key.startsWith('Fn::ForEach::')) {
        const [variable, collection, members] = value as [string, unknown, Bag];
        for (const item of settle(collection, loops) as string[]) {
          const inner = { ...loops, [variable]: item };
          for (const [k, v] of Object.entries(members)) {
            const body = settle({ [k]: v }, inner) as Bag;
            for (const [sk, sv] of Object.entries(body)) {
              out[sk.replaceAll(`\${${variable}}`, item).replaceAll(`&{${variable}}`, item)] = sv;
            }
          }
        }
        continue;
      }
      const own = settle(value, loops);
      if (own !== DROP) out[key] = own;
    }
    return out;
  };

  const out: Bag = {};
  for (const [section, value] of Object.entries(template)) {
    if (section === 'Transform') continue;
    if (section === 'Conditions') {
      for (const [k, v] of Object.entries(value as Bag)) if (k.startsWith('Fn::ForEach::')) expandConditions(v);
      out[section] = Object.fromEntries(
        Object.entries(conditions).map(([k, v]) => [k, settleOperands(v)])
      );
    } else if (section === 'Resources' || section === 'Outputs') out[section] = settle(value, {});
    else out[section] = value;
  }
  function settleOperands(node: unknown): unknown {
    const [fn, args] = Object.entries(node as Bag)[0]!;
    if (fn === 'Condition') return node;
    if (fn === 'Fn::Equals') return { [fn]: (args as unknown[]).map((a) => settle(a, {})) };
    return { [fn]: (args as unknown[]).map(settleOperands) };
  }
  const looked = [...(JSON.stringify(out).matchAll(/\{\{resolve:ssm:([^}]*)\}\}/g))].map((m) => m[1]!);
  const missing = looked.filter((name) => !name.startsWith('/there/'));
  if (env.transform && missing.length > 0) throw new Error(`Parameters: [${missing.join(' ')}] cannot be found.`);
  if (env.transform) refuseAbsent(out, verdict);
  return out;
}

function refuseAbsent(processed: Bag, verdict: (name: string) => boolean): void {
  const resources = (processed['Resources'] ?? {}) as Record<string, Bag>;
  const absent = new Set(
    Object.entries(resources).flatMap(([id, r]) => {
      const condition = r['Condition'];
      return typeof condition === 'string' && !verdict(condition) ? [id] : [];
    })
  );
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!isBag(node)) return;
    const names = [
      ...(typeof node['Ref'] === 'string' ? [node['Ref']] : []),
      ...[node['Fn::GetAtt']].flat().slice(0, 1).map((n) => String(n).split('.')[0]!),
      ...[...String([node['Fn::Sub']].flat()[0]).matchAll(/\$\{([^}.]+)/g)].map((m) => m[1]!),
    ];
    const hit = names.find((n) => absent.has(n));
    if (hit !== undefined) throw new Error(`Unresolved resource dependencies [${hit}]`);
    Object.values(node).forEach(visit);
  };
  for (const [id, r] of Object.entries(resources)) if (!absent.has(id)) visit(r);
}
