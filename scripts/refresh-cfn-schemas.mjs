#!/usr/bin/env node
// @ts-check

import {
  CloudFormationClient,
  DescribeTypeCommand,
} from '@aws-sdk/client-cloudformation';
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import AdmZip from 'adm-zip';
// Imports .ts under Node type stripping (below Node 22.18 needs --experimental-strip-types); do
// not duplicate the parser in JS.
import { parseCreateOnlyPropertyPointers } from '../src/provisioning/create-only-paths.ts';
import { parseReadOnlyPropertyPointers } from '../src/provisioning/read-only-paths.ts';
import { extractClosedObjectMembers } from '../src/provisioning/closed-object-members.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const REGISTER_PROVIDERS_PATH = join(
  REPO_ROOT,
  'src/provisioning/register-providers.ts'
);
const FIXTURES_DIR = join(REPO_ROOT, 'tests/fixtures/cfn-schemas');
// DescribeType is aggressively throttled per account, so keep concurrency low.
const CONCURRENCY = 3;
const MAX_RETRIES = 6;
const MAX_NESTED_PATHS_PER_PROPERTY = 5000;
const MAX_NESTED_PATH_DEPTH = 12;

/**
 * @param {string} type
 * @returns {string}
 */
export function fixtureFilename(type) {
  return type.replace(/::/g, '-') + '.json';
}

/**
 * @param {string} source
 * @returns {string[]}
 */
export function extractRegisteredTypes(source) {
  const re = /registry\.register\(\s*['"]([A-Z][\w:]+)['"]/g;
  const types = new Set();
  let m;
  while ((m = re.exec(source)) !== null) {
    types.add(m[1]);
  }
  return Array.from(types).sort();
}

/**
 * @param {string} schemaJson
 * @returns {string[]}
 */
export function extractTopLevelProperties(schemaJson) {
    /** @type {{properties?: Record<string, unknown>, readOnlyProperties?: string[]}} */
  const schema = JSON.parse(schemaJson);
  if (!schema.properties || typeof schema.properties !== 'object') {
    return [];
  }
  return Object.keys(schema.properties).sort();
}

/**
 * @param {string} schemaJson
 * @returns {string[]}
 */
export function extractReadOnlyProperties(schemaJson) {
    /** @type {{readOnlyProperties?: string[]}} */
  const schema = JSON.parse(schemaJson);
  if (!Array.isArray(schema.readOnlyProperties)) {
    return [];
  }
  return schema.readOnlyProperties
    .filter((p) => typeof p === 'string' && p.startsWith('/properties/'))
    .map((p) => p.replace(/^\/properties\//, ''))
    .filter((p) => !p.includes('/'))
    .sort();
}

/**
 * @param {string} schemaJson
 * @returns {string[]}
 */
export function extractCreateOnlyProperties(schemaJson) {
    /** @type {{createOnlyProperties?: string[]}} */
  const schema = JSON.parse(schemaJson);
  if (!Array.isArray(schema.createOnlyProperties)) {
    return [];
  }
  return schema.createOnlyProperties
    .filter((p) => typeof p === 'string' && p.startsWith('/properties/'))
    .map((p) => p.replace(/^\/properties\//, ''))
    .filter((p) => !p.includes('/'))
    .sort();
}

/**
 * Must use the same parse as the live resolver.
 * @param {string} schemaJson
 * @returns {string[][]}
 */
export function extractCreateOnlyPropertyPaths(schemaJson) {
    /** @type {{createOnlyProperties?: unknown}} */
  const schema = JSON.parse(schemaJson);
  return parseCreateOnlyPropertyPointers(schema.createOnlyProperties).sort(comparePaths);
}

/**
 * @param {string} schemaJson
 * @returns {string[][]}
 */
export function extractConditionalCreateOnlyPropertyPaths(schemaJson) {
    /** @type {{conditionalCreateOnlyProperties?: unknown}} */
  const schema = JSON.parse(schemaJson);
  return parseCreateOnlyPropertyPointers(schema.conditionalCreateOnlyProperties).sort(comparePaths);
}

/**
 * @param {string} schemaJson
 * @returns {string[][]}
 */
export function extractReadOnlyPropertyPaths(schemaJson) {
    /** @type {{readOnlyProperties?: unknown}} */
  const schema = JSON.parse(schemaJson);
  return parseReadOnlyPropertyPointers(schema.readOnlyProperties).sort(comparePaths);
}

/**
 * @param {string[]} a
 * @param {string[]} b
 * @returns {number}
 */
function comparePaths(a, b) {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
}

/**
 * @param {string} schemaJson
 * @returns {string[]}
 */
export function extractPrimaryIdentifier(schemaJson) {
    /** @type {{primaryIdentifier?: string[]}} */
  const schema = JSON.parse(schemaJson);
  if (!Array.isArray(schema.primaryIdentifier)) {
    return [];
  }
  return schema.primaryIdentifier
    .filter((p) => typeof p === 'string' && p.startsWith('/properties/'))
    .map((p) => p.replace(/^\/properties\//, ''))
    .filter((p) => !p.includes('/'))
    .sort();
}

/**
 * @param {string} schemaJson
 * @returns {Record<string, string[]>}
 */
export function extractNestedPropertyNames(schemaJson) {
    /**
   * @type {{properties?: Record<string, unknown>, definitions?: Record<string, unknown>}}
   */
  const schema = JSON.parse(schemaJson);
  if (!schema.properties || typeof schema.properties !== 'object') {
    return {};
  }
  const definitions =
    schema.definitions && typeof schema.definitions === 'object' ? schema.definitions : {};

    /**
   * @param {unknown} node
   * @param {Set<string>} names
   * @param {Set<string>} seenRefs
   */
  function walk(node, names, seenRefs) {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, names, seenRefs);
      return;
    }
    const obj = /** @type {Record<string, unknown>} */ (node);
    const ref = obj['$ref'];
    if (typeof ref === 'string' && ref.startsWith('#/definitions/')) {
      const defName = ref.slice('#/definitions/'.length);
      if (!seenRefs.has(defName)) {
        seenRefs.add(defName);
        walk(definitions[defName], names, seenRefs);
      }
    }
    const props = obj['properties'];
    if (props && typeof props === 'object' && !Array.isArray(props)) {
      for (const [key, sub] of Object.entries(props)) {
        names.add(key);
        walk(sub, names, seenRefs);
      }
    }
    // patternProperties keys are regexes, not property names: walk only value schemas.
    for (const key of ['items', 'additionalProperties', 'oneOf', 'anyOf', 'allOf']) {
      if (obj[key] && typeof obj[key] === 'object') walk(obj[key], names, seenRefs);
    }
    const patternProps = obj['patternProperties'];
    if (patternProps && typeof patternProps === 'object' && !Array.isArray(patternProps)) {
      for (const sub of Object.values(patternProps)) walk(sub, names, seenRefs);
    }
  }

    /** @type {Record<string, string[]>} */
  const out = {};
  for (const [topName, sub] of Object.entries(schema.properties)) {
    const names = new Set();
    walk(sub, names, new Set());
    if (names.size > 0) {
      out[topName] = Array.from(names).sort();
    }
  }
  return out;
}

/**
 * Cycle guard is per-branch (ancestors only).
 * @param {string} schemaJson
 * @param {string} [typeName]
 * @returns {Record<string, string[]>}
 */
export function extractNestedPropertyPaths(schemaJson, typeName = '<schema>') {
    /**
   * @type {{properties?: Record<string, unknown>, definitions?: Record<string, unknown>}}
   */
  const schema = JSON.parse(schemaJson);
  if (!schema.properties || typeof schema.properties !== 'object') {
    return {};
  }
  const definitions =
    schema.definitions && typeof schema.definitions === 'object' ? schema.definitions : {};

    /**
   * @param {unknown} node
   * @param {readonly string[]} prefix
   * @param {ReadonlySet<string>} ancestorRefs
   * @param {Set<string>} paths
   */
  function walk(node, prefix, ancestorRefs, paths) {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, prefix, ancestorRefs, paths);
      return;
    }
    if (prefix.length >= MAX_NESTED_PATH_DEPTH) return;
    const obj = /** @type {Record<string, unknown>} */ (node);
    const ref = obj['$ref'];
    if (typeof ref === 'string' && ref.startsWith('#/definitions/')) {
      const defName = ref.slice('#/definitions/'.length);
      if (!ancestorRefs.has(defName)) {
        walk(definitions[defName], prefix, new Set([...ancestorRefs, defName]), paths);
      }
    }
    const props = obj['properties'];
    if (props && typeof props === 'object' && !Array.isArray(props)) {
      for (const [key, sub] of Object.entries(props)) {
        const next = [...prefix, key];
        paths.add(next.join('.'));
        walk(sub, next, ancestorRefs, paths);
      }
    }
    for (const key of ['items', 'additionalProperties', 'oneOf', 'anyOf', 'allOf']) {
      if (obj[key] && typeof obj[key] === 'object') {
        walk(obj[key], prefix, ancestorRefs, paths);
      }
    }
    const patternProps = obj['patternProperties'];
    if (patternProps && typeof patternProps === 'object' && !Array.isArray(patternProps)) {
      for (const sub of Object.values(patternProps)) walk(sub, prefix, ancestorRefs, paths);
    }
  }

    /** @type {Record<string, string[]>} */
  const out = {};
  for (const [topName, sub] of Object.entries(schema.properties)) {
        /** @type {Set<string>} */
    const paths = new Set();
    walk(sub, [], new Set(), paths);
    if (paths.size > MAX_NESTED_PATHS_PER_PROPERTY) {
      throw new Error(
        `${typeName}: nested path capture for "${topName}" exceeded ` +
          `${MAX_NESTED_PATHS_PER_PROPERTY} paths (${paths.size}) — a diamond-shaped ` +
          'definition graph makes the per-branch walk combinatorial. Raise ' +
          'MAX_NESTED_PATHS_PER_PROPERTY in scripts/refresh-cfn-schemas.mjs only after ' +
          'confirming the fixture stays reviewable.'
      );
    }
    if (paths.size > 0) {
      out[topName] = Array.from(paths).sort();
    }
  }
  return out;
}

/**
 * @param {unknown} node
 * @param {Record<string, unknown>} definitions
 * @param {Set<string>} seenRefs
 * @returns {'array' | 'object' | 'scalar' | 'mixed'}
 */
function classifyShape(node, definitions, seenRefs) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return 'scalar';
  const obj = /** @type {Record<string, unknown>} */ (node);
  const ref = obj['$ref'];
  if (typeof ref === 'string' && ref.startsWith('#/definitions/')) {
    const defName = ref.slice('#/definitions/'.length);
    if (seenRefs.has(defName)) return 'object';
    seenRefs.add(defName);
    return classifyShape(definitions[defName], definitions, seenRefs);
  }
  if (Array.isArray(obj['type'])) return 'mixed';
  if (obj['type'] === 'array') return 'array';
  if (
    obj['type'] === 'object' ||
    obj['properties'] !== undefined ||
    obj['patternProperties'] !== undefined ||
    obj['additionalProperties'] !== undefined
  ) {
    return 'object';
  }
  if (typeof obj['type'] === 'string') return 'scalar';
  for (const key of ['oneOf', 'anyOf', 'allOf']) {
    const arms = obj[key];
    if (Array.isArray(arms) && arms.length > 0) {
      const kinds = new Set(arms.map((a) => classifyShape(a, definitions, new Set(seenRefs))));
      return kinds.size === 1 ? /** @type {any} */ ([...kinds][0]) : 'mixed';
    }
  }
  return 'scalar';
}

/**
 * @param {string} schemaJson
 * @returns {Record<string, Record<string, string>>}
 */
export function extractDefinitionShapes(schemaJson) {
    /**
   * @type {{properties?: Record<string, unknown>, definitions?: Record<string, unknown>}}
   */
  const schema = JSON.parse(schemaJson);
  const definitions =
    schema.definitions && typeof schema.definitions === 'object' ? schema.definitions : {};

    /** @type {Record<string, Record<string, string>>} */
  const out = {};
    /**
   * @param {string} name
   * @param {unknown} def
   */
  const addDefinition = (name, def) => {
    if (def === null || typeof def !== 'object') return;
    const props = /** @type {Record<string, unknown>} */ (def)['properties'];
    if (!props || typeof props !== 'object' || Array.isArray(props)) return;
        /** @type {Record<string, string>} */
    const members = {};
    for (const [memberName, sub] of Object.entries(props)) {
      members[memberName] = classifyShape(sub, definitions, new Set());
    }
    if (Object.keys(members).length > 0) out[name] = members;
  };

  addDefinition('#top', { properties: schema.properties });
  for (const [name, def] of Object.entries(definitions)) {
    addDefinition(name, def);
  }
  return out;
}

/**
 * A missing entry is UNKNOWN: combinator and inline-object required lists are not captured.
 * @param {string} schemaJson
 * @returns {Record<string, string[]>}
 */
export function extractDefinitionRequired(schemaJson) {
    /**
   * @type {{properties?: Record<string, unknown>, required?: unknown, definitions?: Record<string, unknown>}}
   */
  const schema = JSON.parse(schemaJson);
  const definitions =
    schema.definitions && typeof schema.definitions === 'object' ? schema.definitions : {};

    /** @type {Record<string, string[]>} */
  const out = {};
    /**
   * @param {string} name
   * @param {unknown} required
   */
  const addRequired = (name, required) => {
    if (!Array.isArray(required)) return;
    const members = required.filter((m) => typeof m === 'string').sort();
    if (members.length > 0) out[name] = members;
  };

  addRequired('#top', schema.required);
  for (const [name, def] of Object.entries(definitions)) {
    if (def === null || typeof def !== 'object') continue;
    addRequired(name, /** @type {Record<string, unknown>} */ (def)['required']);
  }
  return out;
}

/**
 * Map values are left out: they sit under user-chosen keys.
 * @param {string} schemaJson
 * @returns {Record<string, string[]>}
 */
export function extractNestedRequired(schemaJson) {
  return walkNestedRequired(schemaJson).direct;
}

/**
 * @param {string} schemaJson
 * @returns {Record<string, string[]>}
 */
export function extractCombinatorNestedRequired(schemaJson) {
  return walkNestedRequired(schemaJson).combinator;
}

/**
 * @param {string} schemaJson
 * @returns {Record<string, string[]>}
 */
export function extractOrphanNestedRequired(schemaJson) {
  return walkNestedRequired(schemaJson).orphan;
}

const CONDITIONAL_KEYWORDS = ['not', 'if', 'then', 'else', 'dependentSchemas', 'dependentRequired'];

/**
 * @param {unknown} from
 * @param {Record<string, unknown>} definitions
 * @returns {string[]}
 */
function orphanRoots(from, definitions) {
  const defOf = (/** @type {string} */ name) =>
    Object.hasOwn(definitions, name) ? definitions[name] : undefined;
    /**
   * @param {unknown} node
   * @param {Set<string>} into
   */
  const refsIn = (node, into) => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const n of node) refsIn(n, into);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === '$ref' && typeof v === 'string' && v.startsWith('#/definitions/')) {
        into.add(v.slice('#/definitions/'.length));
      } else refsIn(v, into);
    }
  };
    /** @param {Set<string>} set */
  const close = (set) => {
    for (let grew = true; grew; ) {
      grew = false;
      for (const name of [...set]) {
        const inner = new Set();
        refsIn(defOf(name), inner);
        for (const r of inner) if (!set.has(r)) (set.add(r), (grew = true));
      }
    }
  };
    /** @type {Set<string>} */
  const reached = new Set();
  refsIn(from, reached);
  close(reached);
  const orphans = Object.keys(definitions).filter((name) => !reached.has(name));
  const fromOrphans = new Set();
  for (const name of orphans) {
    const inner = new Set();
    refsIn(defOf(name), inner);
    for (const r of inner) if (r !== name) fromOrphans.add(r);
  }
  const roots = orphans.filter((n) => !fromOrphans.has(n)).sort();
  const covered = new Set(roots);
  for (;;) {
    close(covered);
    const left = orphans.filter((n) => !covered.has(n)).sort();
    if (left.length === 0) return roots;
    roots.push(/** @type {string} */ (left[0]));
    covered.add(/** @type {string} */ (left[0]));
  }
}

/**
 * @param {string} schemaJson
 * @returns {{direct: Record<string, string[]>, combinator: Record<string, string[]>, orphan: Record<string, string[]>}}
 */
function walkNestedRequired(schemaJson) {
    /**
   * @type {{properties?: Record<string, unknown>, definitions?: Record<string, unknown>}}
   */
  const schema = JSON.parse(schemaJson);
  const definitions =
    schema.definitions && typeof schema.definitions === 'object' ? schema.definitions : {};
  const properties =
    schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  /** Own definitions only: __proto__ / constructor must not reach Object.prototype. */
  const defOf = (/** @type {string} */ name) =>
    Object.hasOwn(definitions, name) ? definitions[name] : undefined;

      /**
       * @typedef {Map<string, Set<string>>} Lists
       * @param {Lists} out
       * @param {readonly string[]} prefix
       * @param {unknown} required
       */
  const record = (out, prefix, required) => {
    if (!Array.isArray(required)) return;
    const members = new Set(required.filter((m) => typeof m === 'string'));
    const key = prefix.join('.');
    const seen = out.get(key);
    out.set(key, seen ? new Set([...seen].filter((m) => members.has(m))) : members);
  };

    /**
   * @param {{direct: Lists, combinator: Lists}} out
   * @param {unknown} node
   * @param {readonly string[]} prefix
   * @param {ReadonlySet<string>} ancestorRefs
   * @param {boolean} inCombinator
   * @param {boolean} isArm
   */
  function walk(out, node, prefix, ancestorRefs, inCombinator, isArm) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return;
    if (prefix.length >= MAX_NESTED_PATH_DEPTH) return;
    const obj = /** @type {Record<string, unknown>} */ (node);
    const where = prefix.join('.') || '#top';
    for (const keyword of CONDITIONAL_KEYWORDS) {
      if (obj[keyword] !== undefined) {
        throw new Error(
          `extractNestedRequired: '${where}' carries \`${keyword}\`, a conditional this capture does not model; classify it by hand`
        );
      }
    }
    const deps = obj['dependencies'];
    if (deps && typeof deps === 'object') {
      for (const [name, dep] of Object.entries(deps)) {
        if (!Array.isArray(dep)) {
          throw new Error(
            `extractNestedRequired: '${where}' carries a schema dependency on '${name}', a conditional this capture does not model; classify it by hand`
          );
        }
      }
    }
    const ref = obj['$ref'];
    if (typeof ref === 'string' && ref.startsWith('#/definitions/')) {
      const defName = ref.slice('#/definitions/'.length);
      if (!ancestorRefs.has(defName)) {
        walk(out, defOf(defName), prefix, new Set([...ancestorRefs, defName]), inCombinator, isArm);
      }
    }
    if (!isArm) record(inCombinator ? out.combinator : out.direct, prefix, obj['required']);
    for (const kind of ['oneOf', 'anyOf']) {
      const arms = obj[kind];
      if (Array.isArray(arms)) {
        for (const arm of arms) walk(out, arm, prefix, ancestorRefs, true, true);
      }
    }
    if (Array.isArray(obj['allOf'])) {
      for (const member of obj['allOf']) walk(out, member, prefix, ancestorRefs, true, isArm);
    }
    const props = obj['properties'];
    if (props && typeof props === 'object' && !Array.isArray(props)) {
      for (const [name, sub] of Object.entries(props)) {
        walk(out, sub, [...prefix, name], ancestorRefs, inCombinator, false);
      }
    }
    if (obj['items'] && typeof obj['items'] === 'object') {
      walk(out, obj['items'], prefix, ancestorRefs, inCombinator, isArm);
    }
  }

  // fromEntries, not result[key] =, so a property named __proto__ stays an ordinary key.
    /**
   * @param {Lists} lists
   * @returns {Record<string, string[]>}
   */
  const finish = (lists) =>
    Object.fromEntries(
      [...lists.keys()]
        .sort()
        .map((key) => /** @type {[string, string[]]} */ ([key, [...(lists.get(key) ?? [])].sort()]))
        .filter(([, members]) => members.length > 0)
    );

  const main = { direct: new Map(), combinator: new Map() };
  for (const [topName, sub] of Object.entries(properties)) {
    walk(main, sub, [topName], new Set(), false, false);
  }
  const direct = finish(main.direct);
  const combinator = finish(main.combinator);
  for (const key of Object.keys(combinator)) if (Object.hasOwn(direct, key)) delete combinator[key];

  const roots = orphanRoots(properties, definitions);
  const orphanOut = { direct: new Map(), combinator: new Map() };
  for (const name of roots) {
    walk(orphanOut, defOf(name), [name], new Set([name]), false, false);
  }
  const orphan = finish(new Map([...orphanOut.combinator, ...orphanOut.direct]));
  for (const key of Object.keys(orphan)) if (Object.hasOwn(direct, key)) delete orphan[key];
  return { direct, combinator, orphan };
}

/**
 * @param {string} schemaJson
 * @returns {Record<string, {kind: 'oneOf' | 'anyOf', arms: string[][]}>}
 */
export function extractRequiredAlternatives(schemaJson) {
  return walkRequiredAlternatives(schemaJson).direct;
}

/**
 * @param {string} schemaJson
 * @returns {Record<string, {kind: 'oneOf' | 'anyOf', arms: string[][]}>}
 */
export function extractOrphanRequiredAlternatives(schemaJson) {
  return walkRequiredAlternatives(schemaJson).orphan;
}

/** @param {string} schemaJson */
function walkRequiredAlternatives(schemaJson) {
    /**
   * @type {{properties?: Record<string, unknown>, definitions?: Record<string, unknown>} & Record<string, unknown>}
   */
  const schema = JSON.parse(schemaJson);
    /** @typedef {Record<string, {kind: 'oneOf' | 'anyOf', arms: string[][]}>} Alternatives */
  if (!schema.properties || typeof schema.properties !== 'object') {
    return { direct: /** @type {Alternatives} */ ({}), orphan: /** @type {Alternatives} */ ({}) };
  }
  const definitions =
    schema.definitions && typeof schema.definitions === 'object' ? schema.definitions : {};
  const defOf = (/** @type {string} */ name) =>
    Object.hasOwn(definitions, name) ? definitions[name] : undefined;

    /**
   * @param {Map<string, {kind: 'oneOf' | 'anyOf', arms: string[][]}>} out
   * @param {unknown} node
   * @param {readonly string[]} prefix
   * @param {ReadonlySet<string>} ancestorRefs
   * @param {boolean} isArm
   */
  function walk(out, node, prefix, ancestorRefs, isArm) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return;
    if (prefix.length >= MAX_NESTED_PATH_DEPTH) return;
    const obj = /** @type {Record<string, unknown>} */ (node);
    const ref = obj['$ref'];
    if (typeof ref === 'string' && ref.startsWith('#/definitions/')) {
      const defName = ref.slice('#/definitions/'.length);
      if (!ancestorRefs.has(defName)) {
        walk(out, defOf(defName), prefix, new Set([...ancestorRefs, defName]), isArm);
      }
    }
    for (const kind of /** @type {const} */ (['oneOf', 'anyOf'])) {
      const arms = obj[kind];
      if (!Array.isArray(arms) || arms.length === 0) continue;
      const required = arms.map((arm) =>
        arm && typeof arm === 'object' && Array.isArray(arm.required)
          ? arm.required.filter((/** @type {unknown} */ m) => typeof m === 'string')
          : []
      );
      for (const arm of arms) walk(out, arm, prefix, ancestorRefs, true);
      if (required.every((members) => members.length === 0)) continue;
      if (isArm) {
        throw new Error(
          `extractRequiredAlternatives: ${kind} at '${prefix.join('.') || '#top'}' sits inside another combinator's arm; classify it by hand`
        );
      }
      if (required.some((members) => members.length === 0)) {
        throw new Error(
          `extractRequiredAlternatives: ${kind} at '${prefix.join('.') || '#top'}' mixes arms that require members with arms that do not; classify it by hand`
        );
      }
      const key = prefix.length === 0 ? '#top' : prefix.join('.');
      const sorted = required
        .map((members) => [...members].sort())
        .sort((a, b) => a.join('+').localeCompare(b.join('+')));
      const entry = { kind, arms: sorted };
      const seen = out.get(key);
      if (seen && JSON.stringify(seen) !== JSON.stringify(entry)) {
        throw new Error(
          `extractRequiredAlternatives: '${key}' carries two different member-alternative combinators; classify it by hand`
        );
      }
      out.set(key, entry);
    }
    if (Array.isArray(obj['allOf'])) {
      for (const member of obj['allOf']) walk(out, member, prefix, ancestorRefs, isArm);
    }
    const props = obj['properties'];
    if (props && typeof props === 'object' && !Array.isArray(props)) {
      for (const [name, sub] of Object.entries(props)) {
        walk(out, sub, [...prefix, name], ancestorRefs, false);
      }
    }
    if (obj['items'] && typeof obj['items'] === 'object') {
      walk(out, obj['items'], prefix, ancestorRefs, isArm);
    }
  }

    /**
   * @param {Map<string, {kind: 'oneOf' | 'anyOf', arms: string[][]}>} m
   * @returns {Alternatives}
   */
  const finish = (m) => Object.fromEntries([...m.keys()].sort().map((k) => [k, /** @type {never} */ (m.get(k))]));
  const main = new Map();
  walk(main, schema, [], new Set(), false);
  const direct = finish(main);
  const orphanOut = new Map();
  // Start from the schema root, never from definitions itself.
  const walked = Object.entries(schema).filter(([k]) => k !== 'definitions');
  for (const name of orphanRoots(walked, definitions)) {
    walk(orphanOut, defOf(name), [name], new Set([name]), false);
  }
  const orphan = finish(orphanOut);
  for (const k of Object.keys(orphan)) if (Object.hasOwn(direct, k)) delete orphan[k];
  return { direct, orphan };
}


/**
 * @typedef {object} ShapeNode
 * @property {Set<string> | undefined} types
 * @property {Set<string> | undefined} raw
 * @property {Map<string, unknown> | undefined} enum
 * @property {Map<string, ShapeNode>} props
 * @property {boolean} closed
 * @property {ShapeNode | undefined} items
 * @property {ShapeNode | undefined} free a map's value, under a key `props` does not name
 * @property {boolean} [cut] the walk stopped here, so the schema may say more
 * @property {Set<string>} untyped names beside `free` whose type is not `free`'s
 * @returns {ShapeNode}
 */
function anyShape() {
  return {
    types: undefined,
    raw: undefined,
    enum: undefined,
    props: new Map(),
    closed: false,
    items: undefined,
    free: undefined,
    untyped: new Set(),
  };
}

/**
 * @template T
 * @param {Map<string, T> | undefined} a
 * @param {Map<string, T> | undefined} b
 * @returns {Map<string, T> | undefined}
 */
function joinMaps(a, b) {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const both = new Map([...a].filter(([k]) => b.has(k)));
  return both.size > 0 ? both : undefined;
}

/**
 * @template T
 * @param {readonly (Map<string, T> | undefined)[]} maps
 * @returns {Map<string, T> | undefined}
 */
function meetMaps(maps) {
    /** @type {Map<string, T>} */
  const out = new Map();
  for (const m of maps) {
    if (m === undefined) return undefined;
    for (const [k, v] of m) out.set(k, v);
  }
  return out;
}

/** @param {Set<string> | undefined} set */
const asMap = (set) => (set === undefined ? undefined : new Map([...set].map((t) => [t, t])));
/** @param {Map<string, string> | undefined} map */
const asSet = (map) => (map === undefined ? undefined : new Set(map.keys()));

/**
 * Contradicting kinds read as "anything", which never refuses.
 * @param {ShapeNode} a
 * @param {ShapeNode} b
 * @returns {ShapeNode}
 */
function joinShapes(a, b) {
    /** @type {Set<string> | undefined} */
  let types;
  if (a.types === undefined) types = b.types;
  else if (b.types === undefined) types = a.types;
  else {
    const both = new Set([...a.types].filter((t) => b.types?.has(t)));
    types = both.size > 0 ? both : undefined;
  }
  const props = new Map(a.props);
  for (const [key, node] of b.props) {
    const mine = props.get(key);
    props.set(key, mine ? joinShapes(mine, node) : node);
  }
  const items =
    a.items && b.items ? joinShapes(a.items, b.items) : (a.items ?? b.items);
  const free = a.free && b.free ? joinShapes(a.free, b.free) : (a.free ?? b.free);
  return {
    types,
    raw: asSet(joinMaps(asMap(a.raw), asMap(b.raw))),
    enum: joinMaps(a.enum, b.enum),
    props,
    closed: a.closed || b.closed,
    items,
    free,
    untyped: new Set([...a.untyped, ...b.untyped]),
  };
}

/**
 * @param {readonly ShapeNode[]} arms
 * @returns {ShapeNode}
 */
function meetShapes(arms) {
  if (arms.length === 0) return anyShape();
    /** @type {Set<string> | undefined} */
  let types = new Set();
  for (const arm of arms) {
    if (arm.types === undefined) {
      types = undefined;
      break;
    }
    for (const t of arm.types) types.add(t);
  }
  const objectArms = arms.filter((a) => a.types === undefined || a.types.has('object'));
  const props = new Map();
  const keys = new Set(objectArms.flatMap((a) => [...a.props.keys()]));
  for (const key of keys) {
        /** @type {ShapeNode[]} */
    const nodes = [];
    let constrained = true;
    for (const arm of objectArms) {
      const node = arm.props.get(key);
      if (node) nodes.push(node);
      else if (!arm.closed) constrained = false;
    }
    if (constrained && nodes.length > 0) props.set(key, meetShapes(nodes));
  }
  const arrayArms = arms.filter((a) => a.types === undefined || a.types.has('array'));
  const items =
    arrayArms.length > 0 && arrayArms.every((a) => a.items)
      ? meetShapes(arrayArms.map((a) => /** @type {ShapeNode} */ (a.items)))
      : undefined;
  const openArms = objectArms.filter((a) => !a.closed);
  const free =
    openArms.length > 0 && openArms.every((a) => a.free)
      ? meetShapes(openArms.map((a) => /** @type {ShapeNode} */ (a.free)))
      : undefined;
  const untyped = new Set(objectArms.flatMap((a) => [...a.untyped]));
  for (const key of keys) {
    if (props.has(key) || !free) continue;
    const own = objectArms.flatMap((a) => a.props.get(key) ?? []);
    const kind = free.raw?.size === 1 ? [...free.raw][0] : undefined;
    const same = own.every((n) => n.raw?.size === 1 && n.raw.has(/** @type {string} */ (kind)));
    if (kind === undefined || !SCALAR_KINDS.has(kind) || !same) untyped.add(key);
  }
  return {
    types,
    raw: asSet(meetMaps(arms.map((a) => asMap(a.raw)))),
    enum: meetMaps(arms.map((a) => a.enum)),
    props,
    closed: objectArms.length > 0 && objectArms.every((a) => a.closed),
    items,
    free,
    untyped,
  };
}

/**
 * Emit an entry only where JSON Schema itself refuses the other kind: a false one blocks a valid
 * deploy.
 * @param {string} schemaJson
 * @returns {Record<string, string>}
 */
export function extractPropertyShapes(schemaJson) {
    /** @type {Map<string, string>} */
  const out = new Map();
    /**
   * @param {ShapeNode} node
   * @param {string} path
   */
  function flatten(node, path) {
    if (node.types?.size === 1) {
      const [kind] = node.types;
      if (kind === 'array' || kind === 'object') out.set(path, kind);
    }
    for (const [name, child] of node.props) flatten(child, `${path}.${name}`);
    if (node.items) flatten(node.items, `${path}[]`);
  }
  for (const [topName, tree] of shapeTrees(schemaJson)) flatten(tree, topName);
    /** @type {Record<string, string>} */
  const result = {};
  for (const key of [...out.keys()].sort()) result[key] = /** @type {string} */ (out.get(key));
  return result;
}

/**
 * @param {string} schemaJson
 * @returns {{propertyTypes: Record<string, string>, propertyEnums: Record<string, unknown[]>}}
 */
export function extractPropertyTypes(schemaJson) {
    /** @type {Map<string, string>} */
  const types = new Map();
    /** @type {Map<string, unknown[]>} */
  const enums = new Map();
    /**
   * @param {ShapeNode} node
   * @param {string} path
   */
  function flatten(node, path) {
    if (node.raw !== undefined) types.set(path, [...node.raw].sort().join('|'));
    if (node.enum !== undefined) {
      const sorted = [...node.enum.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      enums.set(
        path,
        sorted.map(([, v]) => v)
      );
    }
    for (const [name, child] of node.props) flatten(child, `${path}.${name}`);
    if (node.items) flatten(node.items, `${path}[]`);
  }
  for (const [topName, tree] of shapeTrees(schemaJson)) flatten(tree, topName);
    /** @param {Map<string, unknown>} m */
  const sortedRecord = (m) => Object.fromEntries([...m.keys()].sort().map((k) => [k, m.get(k)]));
  return { propertyTypes: sortedRecord(types), propertyEnums: sortedRecord(enums) };
}

export const FREE_KEY = '{}';
const SCALAR_KINDS = new Set(['string', 'integer', 'number', 'boolean']);

/**
 * The rows `extractPropertyTypes` leaves out: each one below a map, whose free key is the segment
 * `{}`. A `named` row is a property beside free keys that has no single type of its own.
 * @param {string} schemaJson
 * @returns {Record<string, string>}
 */
export function extractFreeKeyTypes(schemaJson) {
  /** @type {Record<string, string>} */
  const out = {};
  /**
   * @param {ShapeNode} node
   * @param {string} path
   * @param {boolean} inMap
   */
  function flatten(node, path, inMap) {
    if (inMap && node.raw !== undefined) out[path] = [...node.raw].sort().join('|');
    for (const [name, child] of node.props) flatten(child, `${path}.${name}`, inMap);
    if (node.items) flatten(node.items, `${path}[]`, inMap);
    if (!node.free) return;
    flatten(node.free, `${path}.${FREE_KEY}`, true);
    for (const name of node.untyped) if (!node.props.has(name)) out[`${path}.${name}`] = 'named';
    for (const [name, child] of node.props) {
      const kind = child.raw?.size === 1 ? [...child.raw][0] : undefined;
      if (kind === undefined || !SCALAR_KINDS.has(kind)) out[`${path}.${name}`] = 'named';
    }
  }
  for (const [topName, tree] of shapeTrees(schemaJson)) flatten(tree, topName, false);
  /**
   * The scalar maps of a definition that nests itself, one level in: the read above stops there.
   * @param {ShapeNode} node
   * @param {string} path
   */
  function flattenNested(node, path) {
    if (node.free) {
      const kind = node.free.raw?.size === 1 ? [...node.free.raw][0] : undefined;
      if (kind !== undefined && SCALAR_KINDS.has(kind)) out[`${path}.${FREE_KEY}`] ??= kind;
      return;
    }
    for (const [name, child] of node.props) flattenNested(child, `${path}.${name}`);
    if (node.items) flattenNested(node.items, `${path}[]`);
  }
  for (const [topName, tree] of shapeTrees(schemaJson, 2)) flattenNested(tree, topName);
  return out;
}

/**
 * Paths whose value may be an object of members the schema does not type at all.
 * @param {string} schemaJson
 * @returns {string[]}
 */
export function extractOpenObjects(schemaJson) {
  /** @type {Set<string>} */
  const out = new Set();
  /**
   * @param {ShapeNode} node
   * @param {string} path
   */
  function flatten(node, path) {
    const admits = node.types === undefined || node.types.has('object');
    if (admits && !node.cut && node.props.size === 0 && !node.items && !node.closed) {
      if (!node.free || node.free.raw?.size !== 1) out.add(path);
    }
    for (const [name, child] of node.props) flatten(child, `${path}.${name}`);
    if (node.items) flatten(node.items, `${path}[]`);
    if (node.free) flatten(node.free, `${path}.${FREE_KEY}`);
  }
  for (const [topName, tree] of shapeTrees(schemaJson)) flatten(tree, topName);
  return [...out].sort();
}

/**
 * @param {unknown} node
 * @returns {node is Record<string, unknown>}
 */
const isPlainNode = (node) => node !== null && typeof node === 'object' && !Array.isArray(node);

/**
 * @param {string} schemaJson
 * @param {number} [unroll] how many times a path may enter one definition
 * @returns {Map<string, ShapeNode>}
 */
function shapeTrees(schemaJson, unroll = 1) {
    /**
   * @type {{properties?: Record<string, unknown>, definitions?: Record<string, unknown>, handlers?: unknown}}
   */
  const schema = JSON.parse(schemaJson);
  if (!schema.properties || typeof schema.properties !== 'object') return new Map();
  // Legacy types (no handlers) have schemas known to be wrong, so they yield nothing.
  if (!schema.handlers || typeof schema.handlers !== 'object') return new Map();
  const definitions =
    schema.definitions && typeof schema.definitions === 'object' ? schema.definitions : {};

    /**
   * @param {unknown} node
   * @param {readonly string[]} ancestorRefs
   * @param {number} depth
   * @returns {ShapeNode}
   */
  function shapeOf(node, ancestorRefs, depth) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return anyShape();
    if (depth >= MAX_NESTED_PATH_DEPTH) return { ...anyShape(), cut: true };
    const obj = /** @type {Record<string, unknown>} */ (node);
    const ref = obj['$ref'];
    if (typeof ref === 'string') {
      if (!ref.startsWith('#/definitions/')) return anyShape();
      const defName = ref.slice('#/definitions/'.length);
      if (ancestorRefs.filter((name) => name === defName).length >= unroll) {
        return { ...anyShape(), cut: true };
      }
      return shapeOf(definitions[defName], [...ancestorRefs, defName], depth);
    }
    const kindOf = (/** @type {unknown} */ t) =>
      t === 'array' || t === 'object' ? t : 'scalar';
    const rawType = obj['type'];
        /** @type {ShapeNode} */
    let result = {
      types:
        typeof rawType === 'string'
          ? new Set([kindOf(rawType)])
          : Array.isArray(rawType) && rawType.length > 0
            ? new Set(rawType.map(kindOf))
            : undefined,
      raw:
        typeof rawType === 'string'
          ? new Set([rawType])
          : Array.isArray(rawType) && rawType.length > 0
            ? new Set(rawType.map(String))
            : undefined,
      enum: Array.isArray(obj['enum'])
        ? new Map(obj['enum'].map((v) => [JSON.stringify(v), v]))
        : 'const' in obj
          ? new Map([[JSON.stringify(obj['const']), obj['const']]])
          : undefined,
      props: new Map(),
      closed: obj['additionalProperties'] === false && obj['patternProperties'] === undefined,
      items: undefined,
      free: undefined,
      untyped: new Set(),
    };
    const props = obj['properties'];
    if (props && typeof props === 'object' && !Array.isArray(props)) {
      for (const [name, sub] of Object.entries(props)) {
        result.props.set(name, shapeOf(sub, ancestorRefs, depth + 1));
      }
    }
    const items = obj['items'];
    if (items && typeof items === 'object' && !Array.isArray(items)) {
      result.items = shapeOf(items, ancestorRefs, depth + 1);
    }
    result.free = freeShapeOf(obj, ancestorRefs, depth);
    const allOf = obj['allOf'];
    if (Array.isArray(allOf)) {
      for (const arm of allOf) result = joinShapes(result, shapeOf(arm, ancestorRefs, depth));
    }
    for (const key of ['oneOf', 'anyOf']) {
      const arms = obj[key];
      if (Array.isArray(arms) && arms.length > 0) {
        result = joinShapes(result, meetShapes(arms.map((a) => shapeOf(a, ancestorRefs, depth))));
      }
    }
    return result;
  }

  /**
   * @param {Record<string, unknown>} obj
   * @param {readonly string[]} ancestorRefs
   * @param {number} depth
   * @returns {ShapeNode | undefined}
   */
  function freeShapeOf(obj, ancestorRefs, depth) {
    const patterns = isPlainNode(obj['patternProperties']) ? obj['patternProperties'] : {};
    const rest = obj['additionalProperties'];
    const values = Object.values(patterns);
    if (isPlainNode(rest)) values.push(rest);
    // An open map types only the keys a pattern matches; every anchorless one matches any real key.
    else if (rest !== false && Object.keys(patterns).every((p) => p.startsWith('^'))) return undefined;
    if (values.length === 0) return undefined;
    return meetShapes(values.map((v) => shapeOf(v, ancestorRefs, depth + 1)));
  }

    /** @type {Map<string, ShapeNode>} */
  const trees = new Map();
  for (const [topName, sub] of Object.entries(schema.properties)) {
    trees.set(topName, shapeOf(sub, [], 0));
  }
  return trees;
}

/**
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withRetry(fn) {
  let lastErr;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const code =
        err && typeof err === 'object' && 'name' in err ? String(err.name) : '';
      const status =
        err && typeof err === 'object' && '$metadata' in err
          ? /** @type {{httpStatusCode?: number}} */ (err.$metadata)?.httpStatusCode
          : undefined;
      const retryable =
        /Rate exceeded|Throttl|TooManyRequests/i.test(msg) ||
        /Throttl/i.test(code) ||
        status === 429 ||
        status === 503;
      if (!retryable || attempt === MAX_RETRIES - 1) {
        throw err;
      }
      const baseMs = 1000 * 2 ** attempt;
      const jitterMs = Math.floor(Math.random() * 500);
      await new Promise((r) => setTimeout(r, baseMs + jitterMs));
    }
  }
  throw lastErr;
}

/** @returns {string} */
function today() {
  // Date only: a full timestamp would churn every fixture on each refresh.
  return /** @type {string} */ (new Date().toISOString().split('T')[0]);
}

/**
 * Shared by both capture sources.
 * @param {string} schemaJson
 * @param {string} resourceType
 * @param {string} generatedAt
 * @returns {{resourceType: string, generatedAt: string, properties: string[], readOnlyProperties: string[], createOnlyProperties: string[], createOnlyPropertyPaths: string[][], primaryIdentifier: string[]} & Record<string, unknown>}
 */
export function buildFixture(schemaJson, resourceType, generatedAt) {
  const nestedProperties = extractNestedPropertyNames(schemaJson);
  const nestedPropertyPaths = extractNestedPropertyPaths(schemaJson, resourceType);
  const definitionShapes = extractDefinitionShapes(schemaJson);
  const definitionRequired = extractDefinitionRequired(schemaJson);
  const nestedRequired = extractNestedRequired(schemaJson);
  const combinatorNestedRequired = extractCombinatorNestedRequired(schemaJson);
  const orphanNestedRequired = extractOrphanNestedRequired(schemaJson);
  const requiredAlternatives = extractRequiredAlternatives(schemaJson);
  const orphanRequiredAlternatives = extractOrphanRequiredAlternatives(schemaJson);
  const propertyShapes = extractPropertyShapes(schemaJson);
  const { propertyTypes, propertyEnums } = extractPropertyTypes(schemaJson);
  const conditionalCreateOnlyPropertyPaths = extractConditionalCreateOnlyPropertyPaths(schemaJson);
  const closedObjectMembers = extractClosedObjectMembers(JSON.parse(schemaJson)) ?? {};
  return {
    resourceType,
    generatedAt,
    properties: extractTopLevelProperties(schemaJson),
    readOnlyProperties: extractReadOnlyProperties(schemaJson),
    createOnlyProperties: extractCreateOnlyProperties(schemaJson),
    // Always emit, [] included: the runtime reads a missing entry as "no snapshot for this type".
    createOnlyPropertyPaths: extractCreateOnlyPropertyPaths(schemaJson),
    primaryIdentifier: extractPrimaryIdentifier(schemaJson),
    ...(conditionalCreateOnlyPropertyPaths.length > 0 ? { conditionalCreateOnlyPropertyPaths } : {}),
    ...(Object.keys(nestedProperties).length > 0 ? { nestedProperties } : {}),
    ...(Object.keys(nestedPropertyPaths).length > 0 ? { nestedPropertyPaths } : {}),
    ...(Object.keys(definitionShapes).length > 0 ? { definitionShapes } : {}),
    ...(Object.keys(definitionRequired).length > 0 ? { definitionRequired } : {}),
    ...(Object.keys(nestedRequired).length > 0 ? { nestedRequired } : {}),
    ...(Object.keys(combinatorNestedRequired).length > 0 ? { combinatorNestedRequired } : {}),
    ...(Object.keys(orphanNestedRequired).length > 0 ? { orphanNestedRequired } : {}),
    ...(Object.keys(requiredAlternatives).length > 0 ? { requiredAlternatives } : {}),
    ...(Object.keys(orphanRequiredAlternatives).length > 0 ? { orphanRequiredAlternatives } : {}),
    ...(Object.keys(propertyShapes).length > 0 ? { propertyShapes } : {}),
    ...(Object.keys(propertyTypes).length > 0 ? { propertyTypes } : {}),
    ...(Object.keys(propertyEnums).length > 0 ? { propertyEnums } : {}),
    ...(Object.keys(closedObjectMembers).length > 0 ? { closedObjectMembers } : {}),
  };
}

/**
 * @param {Record<string, unknown>} fixture
 * @returns {string}
 */
export function serializeFixture(fixture) {
  return JSON.stringify(fixture, null, 2) + '\n';
}

/**
 * @param {Record<string, unknown>} candidate
 * @param {string | undefined} committedText
 * @returns {boolean}
 */
export function fixtureDiffersIgnoringDate(candidate, committedText) {
  if (committedText === undefined) return true;
    /** @type {Record<string, unknown>} */
  let committed;
  try {
    committed = JSON.parse(committedText);
  } catch {
    return true;
  }
  const anchor = committed['generatedAt'];
  // Overwrite generatedAt rather than delete it: deleting would change serialized key order.
  return (
    serializeFixture({ ...candidate, generatedAt: anchor }) !==
    serializeFixture({ ...committed, generatedAt: anchor })
  );
}

const PUBLIC_SCHEMA_ZIP_URL =
  'https://schema.cloudformation.us-east-1.amazonaws.com/CloudformationSchema.zip';

/** Refuses a truncated bundle, whose missing entries would otherwise read as "no drift". */
const MIN_ZIP_ENTRIES = 1000;

/**
 * Catches a bundle layout or naming change that would make every lookup miss and report "no
 * drift".
 */
const MAX_MISSING_TYPE_RATIO = 0.1;

/**
 * Security limit: also bounds AdmZip's central-directory parse memory; raising it risks OOM. A
 * test pins the arithmetic.
 */
export const MAX_DOWNLOAD_BYTES = 12 * 1024 * 1024;

/**
 * Cap on total uncompressed bytes; keep separate from the download cap, since the real bundle
 * expands about 4.7x.
 */
export const MAX_UNCOMPRESSED_BYTES = 48 * 1024 * 1024;

/**
 * @param {string} type
 * @returns {string}
 */
export function zipEntryName(type) {
  return type.toLowerCase().replace(/::/g, '-') + '.json';
}

/**
 * A type missing from the bundle keeps its fixture.
 * @param {object} args
 * @param {ReadonlyMap<string, string>} args.entries
 * @param {readonly string[]} args.types
 * @param {string} args.fixturesDir
 * @param {string} args.generatedAt
 * @param {(path: string, text: string) => void} args.writeFixture
 * @param {(path: string) => string | undefined} args.readFixture
 * @returns {{drifted: string[], unchanged: string[], missing: string[], failed: Array<{type: string, error: string}>}}
 */
export function refreshFixturesFromEntries({
  entries,
  types,
  fixturesDir,
  generatedAt,
  writeFixture,
  readFixture,
}) {
  if (entries.size < MIN_ZIP_ENTRIES) {
    throw new Error(
      `Schema bundle carries only ${entries.size} entries (floor ${MIN_ZIP_ENTRIES}) — ` +
        'refusing to refresh from a bundle this small. A truncated or replaced artifact ' +
        'that still unzips would make every type look absent and the run report no drift.'
    );
  }
  // An empty type list (the source regex stops matching) would pass both floors and report "no
  // drift".
  if (types.length === 0) {
    throw new Error(
      'No registered resource types to refresh — refusing to report "no drift" over an ' +
        'empty population. Check that extractRegisteredTypes still matches ' +
        'src/provisioning/register-providers.ts.'
    );
  }
  const missing = types.filter((t) => !entries.has(zipEntryName(t)));
  const missingRatio = missing.length / types.length;
  if (missingRatio > MAX_MISSING_TYPE_RATIO) {
    throw new Error(
      `${missing.length} of ${types.length} registered types have no entry in the schema ` +
        `bundle (${(missingRatio * 100).toFixed(1)}%, ceiling ` +
        `${(MAX_MISSING_TYPE_RATIO * 100).toFixed(0)}%) — refusing to refresh. This is the ` +
        'shape an entry-naming or layout change takes, and it would otherwise read as ' +
        `"AWS changed nothing". First few: ${missing.slice(0, 5).join(', ')}`
    );
  }

  /** @type {string[]} */ const drifted = [];
  /** @type {string[]} */ const unchanged = [];
  /** @type {Array<{type: string, error: string}>} */ const failed = [];
  for (const resourceType of types) {
    const schemaJson = entries.get(zipEntryName(resourceType));
    if (schemaJson === undefined) continue;
    const path = join(fixturesDir, fixtureFilename(resourceType));
    try {
      const candidate = buildFixture(schemaJson, resourceType, generatedAt);
      if (!fixtureDiffersIgnoringDate(candidate, readFixture(path))) {
        unchanged.push(resourceType);
        continue;
      }
      writeFixture(path, serializeFixture(candidate));
      drifted.push(resourceType);
    } catch (err) {
      failed.push({
        type: resourceType,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { drifted, unchanged, missing, failed };
}

/**
 * @param {Buffer} zipBuffer
 * @returns {Map<string, string>}
 */
export function readSchemaBundle(zipBuffer) {
  const zip = new AdmZip(zipBuffer);
    /** @type {Map<string, string>} */
  const entries = new Map();
  let uncompressed = 0;
  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;
    if (!entry.entryName.endsWith('.json')) continue;
    // adm-zip inflates an entry declaring size 0 without any limit, and the running total cannot
    // catch it: refuse it.
    if (entry.header.size === 0 && entry.header.compressedSize > 0) {
      throw new Error(
        `Schema bundle entry "${entry.entryName}" declares 0 uncompressed bytes for ` +
          `${entry.header.compressedSize} compressed bytes — refusing to inflate an ` +
          'entry that opts out of its own size bound.'
      );
    }
    // Check the running total before getData(), which materializes each entry in full.
    uncompressed += entry.header.size;
    if (uncompressed > MAX_UNCOMPRESSED_BYTES) {
      throw new Error(
        `Schema bundle expands past the ${MAX_UNCOMPRESSED_BYTES}-byte cap — refusing to continue.`
      );
    }
    // Basename only, so a wrapper directory in the bundle does not make every type look absent.
    const name = entry.entryName.slice(entry.entryName.lastIndexOf('/') + 1);
    entries.set(name, entry.getData().toString('utf8'));
  }
  return entries;
}

/**
 * @param {string} url
 * @returns {Promise<Buffer>}
 */
export async function downloadSchemaBundle(url, fetchImpl = fetch) {
  // Refuse redirects: the bundle has no checksum, so the origin is the only thing pinned.
  let resp;
  try {
    resp = await fetchImpl(url, { redirect: 'error' });
  } catch (err) {
    throw new Error(
      `GET ${url} failed (a redirect is refused on purpose — this job pins the origin ` +
        `because the bundle carries no checksum): ${
          err instanceof Error ? err.message : String(err)
        }${
          // fetch reports refused redirects and network errors alike; only cause tells them apart.
          err instanceof Error && err.cause instanceof Error ? ` (${err.cause.message})` : ''
        }`
    );
  }
  if (!resp.ok) {
    throw new Error(`GET ${url} failed: HTTP ${resp.status} ${resp.statusText}`);
  }
  const declared = Number(resp.headers.get('content-length') ?? '');
  if (declared > MAX_DOWNLOAD_BYTES) {
    throw new Error(
      `Schema bundle declares ${declared} bytes, over the ${MAX_DOWNLOAD_BYTES} cap — refusing to download.`
    );
  }
  if (!resp.body) {
    throw new Error(`GET ${url} returned no body.`);
  }
  // Stream with a running total: a chunked response has no content-length, and arrayBuffer() would
  // buffer it all first.
    /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  for await (const chunk of resp.body) {
    const buf = Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_DOWNLOAD_BYTES) {
      throw new Error(
        `Schema bundle exceeded the ${MAX_DOWNLOAD_BYTES}-byte cap mid-download — aborting.`
      );
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/**
 * @param {readonly string[]} types
 * @param {string | undefined} localZipPath
 * @returns {Promise<number>}
 */
async function refreshFromZip(types, localZipPath) {
  const source = localZipPath ?? PUBLIC_SCHEMA_ZIP_URL;
  console.log(`Reading CFn schema bundle from ${source}`);
  const buffer = localZipPath
    ? await readFile(localZipPath)
    : await downloadSchemaBundle(PUBLIC_SCHEMA_ZIP_URL);
  const entries = readSchemaBundle(buffer);
  console.log(`Bundle carries ${entries.size} type schema(s)`);

  const summary = refreshFixturesFromEntries({
    entries,
    types,
    fixturesDir: FIXTURES_DIR,
    generatedAt: today(),
    writeFixture: (path, text) => {
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, text, 'utf8');
      renameSync(tmp, path);
    },
    readFixture: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : undefined),
  });

  console.log('');
  console.log(
    `${summary.drifted.length} drifted, ${summary.unchanged.length} unchanged, ` +
      `${summary.missing.length} not in the bundle`
  );
  for (const type of summary.drifted) console.log(`  drifted:  ${type}`);
  if (summary.missing.length > 0) {
    console.log('');
    console.log(
      'No entry in the public bundle — fixture left untouched; refresh these with the ' +
        'authenticated DescribeType path:'
    );
    for (const type of summary.missing) console.log(`  ${type}`);
  }
  if (summary.failed.length > 0) {
    console.error('');
    console.error(`${summary.failed.length} type(s) failed to capture:`);
    for (const f of summary.failed) console.error(`  - ${f.type}: ${f.error}`);
    return 2;
  }
  return 0;
}

/**
 * @param {CloudFormationClient} client
 * @param {string} resourceType
 * @returns {Promise<{type: string, ok: true, propertyCount: number} | {type: string, ok: false, error: string}>}
 */
async function processType(client, resourceType) {
  try {
    const resp = await withRetry(() =>
      client.send(new DescribeTypeCommand({ Type: 'RESOURCE', TypeName: resourceType }))
    );
    if (!resp.Schema) {
      return { type: resourceType, ok: false, error: 'DescribeType returned no Schema field' };
    }
    const fixture = buildFixture(resp.Schema, resourceType, today());
    const path = join(FIXTURES_DIR, fixtureFilename(resourceType));
    await writeFile(path, serializeFixture(fixture), 'utf8');
    return { type: resourceType, ok: true, propertyCount: fixture.properties.length };
  } catch (err) {
    return {
      type: resourceType,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * @template T
 * @template R
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
async function pooled(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function next() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, next));
  return results;
}

async function main() {
  const args = process.argv.slice(2);
  const usage =
    'Usage: node scripts/refresh-cfn-schemas.mjs [type-filter] [--only-missing]\n' +
    '       node scripts/refresh-cfn-schemas.mjs --from-zip[=<local.zip>]\n' +
    '  type-filter     substring (or exact) match against registered resource types;\n' +
    '                  WITHOUT it the FULL registered set (~135 types) is re-fetched\n' +
    '  --only-missing  fetch only types with no fixture file yet\n' +
    "  --from-zip      capture from AWS's PUBLIC schema bundle instead of DescribeType\n" +
    '                  (no AWS credentials needed) and rewrite ONLY the fixtures that\n' +
    '                  actually drifted, ignoring generatedAt-only churn. Optionally\n' +
    '                  takes a local zip path instead of downloading. This is the mode\n' +
    '                  the scheduled refresh workflow runs.\n';
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(usage);
    return;
  }
  // An unrecognized flag, including a near-miss like --from-zipX, must not fall through to a full
  // re-fetch.
  const unknownFlags = args.filter(
    (a) =>
      a.startsWith('-') &&
      a !== '--only-missing' &&
      a !== '--from-zip' &&
      !a.startsWith('--from-zip=')
  );
  if (unknownFlags.length > 0) {
    process.stderr.write(`Unknown flag(s): ${unknownFlags.join(', ')}\n${usage}`);
    process.exit(1);
  }
  // An empty argument (unset shell variable) would otherwise trigger a full refresh.
  if (args.some((a) => a === '')) {
    process.stderr.write(`Empty argument — did a shell variable expand to nothing?\n${usage}`);
    process.exit(1);
  }
  const typeFilter = args.find((a) => !a.startsWith('--'));
  const onlyMissing = args.includes('--only-missing');
  const fromZipArg = args.find((a) => a === '--from-zip' || a.startsWith('--from-zip='));

  const source = await readFile(REGISTER_PROVIDERS_PATH, 'utf8');
  const allRegisteredTypes = extractRegisteredTypes(source);

  if (fromZipArg) {
    if (typeFilter !== undefined || onlyMissing) {
      process.stderr.write(
        '--from-zip captures the full registered set and cannot be combined with a ' +
          `type filter or --only-missing.\n${usage}`
      );
      process.exit(1);
    }
    await mkdir(FIXTURES_DIR, { recursive: true });
    const localZipPath = fromZipArg.startsWith('--from-zip=')
      ? fromZipArg.slice('--from-zip='.length)
      : undefined;
    if (localZipPath !== undefined && localZipPath.length === 0) {
      process.stderr.write(`--from-zip= requires a path when the '=' form is used.\n${usage}`);
      process.exit(1);
    }
    process.exitCode = await refreshFromZip(allRegisteredTypes, localZipPath);
    return;
  }

  let types = allRegisteredTypes;
  if (typeFilter) {
    types = types.filter((t) => t === typeFilter || t.includes(typeFilter));
    if (types.length === 0) {
      console.error(`No registered type matched "${typeFilter}".`);
      process.exit(1);
    }
  }

  await mkdir(FIXTURES_DIR, { recursive: true });

  if (onlyMissing) {
    const existing = new Set(await readdir(FIXTURES_DIR));
    const before = types.length;
    types = types.filter((t) => !existing.has(fixtureFilename(t)));
    console.log(`--only-missing: ${before - types.length} fixture(s) already exist, fetching ${types.length}`);
  }

  console.log(`Refreshing CFn schemas for ${types.length} resource type(s)`);
  if (types.length === 0) {
    console.log('Nothing to do.');
    return;
  }

  const client = new CloudFormationClient({
    region: process.env.AWS_REGION || 'us-east-1',
  });

  const results = await pooled(types, CONCURRENCY, (type) => processType(client, type));

  const ok = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);

  console.log('');
  console.log(`✓ ${ok.length} schema(s) refreshed`);
  if (failed.length > 0) {
    console.error(`✗ ${failed.length} schema(s) failed:`);
    for (const f of failed) {
      console.error(`  - ${f.type}: ${'error' in f ? f.error : 'unknown'}`);
    }
    process.exit(2);
  }

  const onDisk = (await readdir(FIXTURES_DIR)).filter(
    (f) => f.endsWith('.json') && !f.startsWith('_')
  );
  const expected = new Set(allRegisteredTypes.map(fixtureFilename));
  const stale = onDisk.filter((f) => !expected.has(f));
  if (stale.length > 0) {
    console.log('');
    console.log('Stale fixture(s) — provider was unregistered. Delete manually:');
    for (const f of stale) {
      console.log(`  ${join('tests/fixtures/cfn-schemas', f)}`);
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
