import { visitComputedGetAtts } from '../getatt-attribute-names.js';
import { subTarget } from '../../utils/sub-target.js';
import { CC_IN_PLACE_UPDATE_DERIVED_ATTRS } from './in-place-cc-derived-attrs.generated.js';
import { isPublicParameter, takenFnIfArms } from '../../deployment/recreate-target-readers.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceChange, PropertyChange } from '../../types/state.js';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../../deployment/secret-redaction/recorded-secrecy.js';
import { splitGetAttStringForm } from '../../deployment/secret-redaction.js';
import {
  holdsMaskLeaf,
  valueMentionsDynamicReference,
} from '../../deployment/secret-redaction/recorded-secrecy.js';
import { unprovenProducerWarning } from './redaction-masks.js';
import { propertyNamedBy } from '../../deployment/secret-redaction/repeated-property.js';
import type { DiffCalculator } from '../diff-calculator.js';
import { secretEchoOracle, usedParts, visibleMove } from './secret-echo.js';
import {
  type SyntheticCreateOnly,
  HAND_IN_PLACE_UPDATE_REVISION_ATTRS,
  HAND_IN_PLACE_UPDATE_STATUS_ATTRS,
  IN_PLACE_UPDATE_DERIVED_ATTRS,
  IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES,
  attributeMovedByChangedProperty,
  REF_READ,
  markNewValueKnownAfterDeploy,
  refMovedByInPlaceUpdate,
  raiseSyntheticRow,
  siblingsOf,
} from './shared.js';

/** Rows only a `NoEcho` parameter's re-check drives: they appear on every deploy. */
const recheckRows = new WeakSet<PropertyChange>();

export const isRecheckRow = (pc: PropertyChange): boolean => recheckRows.has(pc);

/** Whether only a `NoEcho` value that may have moved unseen makes this row an update. */
export function onlyRechecks(change: ResourceChange | undefined): boolean {
  const rows = change?.propertyChanges ?? [];
  return rows.length > 0 && rows.every((pc) => pc.noEchoPromoted === true || recheckRows.has(pc));
}

/**
 * One pass is single-hop; the caller re-runs it to a fixpoint. Speculative promotion is safe: the
 * engine skips unchanged values.
 */
export function promoteInPlaceAttributeDependents(
  this: DiffCalculator,
  changes: Map<string, ResourceChange>,
  desiredTemplate: CloudFormationTemplate,
  rawGetAttRefs: Map<string, Map<string, Map<string, Set<string>>>>,
  syntheticCreateOnlyPaths: ReadonlyMap<string, SyntheticCreateOnly>,
  freshParameters?: ReadonlySet<string>,
  recordedAttributesOf?: (logicalId: string) => Readonly<Record<string, unknown>> | undefined,
  replaces?: (logicalId: string) => boolean,
  conditions?: Readonly<Record<string, boolean>>,
  /** The create-only reads already warned of. */
  onUnproven?: Set<string>
): boolean {
  const changedPropsByUpstream = new Map<string, Set<string>>();
  const inPlaceUpdateTypeByUpstream = new Map<string, string>();
  for (const [logicalId, change] of changes) {
    if (change.changeType !== 'UPDATE') continue;
    const propertyChanges = change.propertyChanges ?? [];
    const isReplacement = propertyChanges.some((pc) => pc.requiresReplacement);
    if (!isReplacement) inPlaceUpdateTypeByUpstream.set(logicalId, change.resourceType);
    const props = propertyChanges
      .map((pc) => pc.path)
      .filter((p): p is string => typeof p === 'string');
    if (props.length > 0) changedPropsByUpstream.set(logicalId, new Set(props));
  }
  const anyFreshParameter = freshParameters !== undefined && freshParameters.size > 0;
  if (
    changedPropsByUpstream.size === 0 &&
    inPlaceUpdateTypeByUpstream.size === 0 &&
    !anyFreshParameter
  ) {
    return false;
  }
  let added = false;
  const holdsSecret = (id: string, attr: string): boolean =>
    hidesText(recordedAttributeOf(recordedAttributesOf?.(id), attr));
  const echoesSecret = secretEchoOracle(
    desiredTemplate,
    getAttRefsForPromotion,
    conditions,
    holdsSecret
  );

  const listedMove = (upstreamId: string, attrs: ReadonlySet<string>): boolean =>
    readsMovingAttribute(
      inPlaceUpdateTypeByUpstream.get(upstreamId),
      attrs,
      changedPropsByUpstream.get(upstreamId),
      (prop) => recordedAndDesiredOf(changes.get(upstreamId), prop, changes, replaces, conditions),
      () => recordedAttributesOf?.(upstreamId)
    );
  /** No table lists the attribute, but its record holds a secret, as does a property that changes. */
  const hiddenMove = (
    upstreamId: string,
    attrs: ReadonlySet<string>
  ): 'moved' | 'unknown' | undefined => {
    if (!inPlaceUpdateTypeByUpstream.has(upstreamId)) return undefined;
    if (![...attrs].some((attr) => attr !== REF_READ && holdsSecret(upstreamId, attr))) {
      return undefined;
    }
    const change = changes.get(upstreamId);
    const changed = changedPropsByUpstream.get(upstreamId);
    const hidden = Object.entries(change?.currentProperties ?? {}).filter(([, value]) =>
      hidesText(value)
    );
    if (!hidden.some(([key]) => changed?.has(key))) return undefined;
    return !onlyRechecks(change) && hidden.every(([key]) => changed?.has(key))
      ? 'moved'
      : 'unknown';
  };
  const moves = (upstreamId: string, attrs: ReadonlySet<string>): boolean =>
    listedMove(upstreamId, attrs) || hiddenMove(upstreamId, attrs) !== undefined;

  for (const [dependentId, perProp] of rawGetAttRefs) {
    const resource = desiredTemplate.Resources[dependentId];
    if (!resource || resource.Type === 'AWS::CDK::Metadata') continue;
    const change = changes.get(dependentId);
    if (!change) continue;
    if (change.changeType !== 'NO_CHANGE' && change.changeType !== 'UPDATE') continue;

    const existingPaths = new Set((change.propertyChanges ?? []).map((pc) => pc.path));
    const syntheticChanges: PropertyChange[] = [];

    for (const [propKey, getAttRefs] of perProp) {
      const ownChange = existingPaths.has(propKey);
      let matched = false;
      const matchedUpstreams: string[] = [];
      let matchedNoEcho = false;
      let hidden: 'moved' | 'unknown' | undefined;
      let listed = false;
      for (const [upstreamId, attrs] of getAttRefs) {
        if (upstreamId === dependentId) continue;
        const isListed = listedMove(upstreamId, attrs);
        const byRecord = isListed ? undefined : hiddenMove(upstreamId, attrs);
        if (isListed || byRecord !== undefined) {
          matched = true;
          listed ||= isListed;
          if (byRecord !== undefined && hidden !== 'moved') hidden = byRecord;
          matchedUpstreams.push(upstreamId);
          continue;
        }
        // Only note the NoEcho match, so a later upstream matching another arm still marks an
        // ordinary propagation.
        if (
          anyFreshParameter &&
          freshParameters.has(upstreamId) &&
          attrs.has(REF_READ) &&
          !Object.hasOwn(desiredTemplate.Resources, upstreamId)
        ) {
          matchedNoEcho = true;
        }
      }
      const noEchoPromoted = !matched && matchedNoEcho;
      const recheck = matched && matchedUpstreams.every((id) => onlyRechecks(changes.get(id)));
      const ceiling = (): Pick<PropertyChange, 'requiresReplacement' | 'nestedCreateOnlyCeiling'> =>
        this.syntheticCeiling(
          change.resourceType,
          propKey,
          syntheticCreateOnlyPaths,
          {
            value: usedParts(resource.Properties?.[propKey], conditions),
            upstreams: matchedUpstreams,
            typeOf: (logicalId) => desiredTemplate.Resources[logicalId]?.Type,
            isPublicParameter: (id) => isPublicParameter(desiredTemplate, id),
            movesVisibly: visibleMove(
              getAttRefsForPromotion,
              echoesSecret,
              (id, attr) =>
                id !== dependentId && !onlyRechecks(changes.get(id)) && moves(id, new Set([attr]))
            ),
            recorded: change.currentProperties?.[propKey],
          },
          siblingsOf(change)
        );
      const own = change.propertyChanges?.find((pc) => pc.path === propKey);
      if (own !== undefined && hidden !== undefined) own.hiddenAttributeMoved = true;
      if (!ownChange && !listed && hidden === 'unknown' && ceiling().requiresReplacement) {
        const site = `${dependentId}.${propKey}`;
        if (onUnproven !== undefined && !onUnproven.has(site)) {
          onUnproven.add(site);
          this.logger.warn(unprovenProducerWarning(dependentId, propKey));
        }
        continue;
      }
      if (ownChange && matched && !recheck) {
        const wasRecheck = own !== undefined && recheckRows.delete(own);
        if (raiseSyntheticRow(change, propKey, ceiling) || wasRecheck) {
          added = true;
          continue;
        }
      }
      if (ownChange) {
        if (matched) markNewValueKnownAfterDeploy(change, propKey, this.replacementRules);
        continue;
      }
      if (noEchoPromoted) matched = true;
      if (!matched) continue;

      const row: PropertyChange = {
        path: propKey,
        oldValue: change.currentProperties?.[propKey],
        newValue: change.desiredProperties?.[propKey],
        ...ceiling(),
        inPlacePropagated: true,
        ...(noEchoPromoted && { noEchoPromoted: true as const }),
        ...(hidden !== undefined && { hiddenAttributeMoved: true as const }),
      };
      if (recheck) recheckRows.add(row);
      syntheticChanges.push(row);
    }

    if (syntheticChanges.length === 0) continue;
    added = true;

    if (change.changeType === 'NO_CHANGE') {
      change.changeType = 'UPDATE';
      change.propertyChanges = syntheticChanges;
      this.logger.debug(
        `UPDATE (in-place attr propagated): ${dependentId} reads a value that may move in this deploy`
      );
    } else {
      change.propertyChanges = [...(change.propertyChanges ?? []), ...syntheticChanges];
    }
  }
  return added;
}

const hidesText = (recorded: unknown): boolean =>
  holdsMaskLeaf(recorded) || valueMentionsDynamicReference(recorded);

function recordedAttributeOf(
  attributes: Readonly<Record<string, unknown>> | undefined,
  attribute: string
): unknown {
  if (attributes === undefined) return undefined;
  if (Object.hasOwn(attributes, attribute)) return attributes[attribute];
  return propertyNamedBy(attributes, attribute)?.value;
}

/** Stands for a `Fn::GetAtt` whose attribute name the plan does not know: it may read any. */
export const COMPUTED_READ = '<computed attribute name>';

/** `extractGetAttRefs` plus the computed reads, by the name `nameOf` finds or as `COMPUTED_READ`. */
export function getAttRefsForPromotion(
  value: unknown,
  nameOf?: (name: unknown) => string | undefined
): Map<string, Set<string>> {
  const refs = extractGetAttRefs(value);
  visitComputedGetAtts(value, (ownerId, name) => {
    refs.set(ownerId, new Set([...(refs.get(ownerId) ?? []), nameOf?.(name) ?? COMPUTED_READ]));
  });
  return refs;
}

function readsMovingAttribute(
  upstreamType: string | undefined,
  attrs: ReadonlySet<string>,
  changedProps: ReadonlySet<string> | undefined,
  valuesOf: (prop: string) => { oldValue: unknown; newValue: unknown } | undefined,
  attributesOf?: () => Readonly<Record<string, unknown>> | undefined
): boolean {
  if (attrs.has(COMPUTED_READ) && (upstreamType !== undefined || changedProps !== undefined)) {
    return true;
  }
  if (upstreamType === undefined) {
    return changedProps !== undefined && [...attrs].some((attr) => changedProps.has(attr));
  }
  // Any attribute or `Ref` of a custom resource can move: an Update re-runs the handler, which may
  // return a new `PhysicalResourceId`.
  if (
    upstreamType.startsWith('Custom::') ||
    upstreamType === 'AWS::CloudFormation::CustomResource'
  ) {
    return true;
  }
  const changed = changedProps ?? new Set<string>();
  return (
    inPlaceMoveVerdict(upstreamType, attrs, changed, valuesOf, attributesOf) !== 'unchanged' ||
    repeatsMovedSecret(attrs, changed, valuesOf, attributesOf)
  );
}

/** A masked attribute may repeat, under any name, a secret that a changed property takes. */
function repeatsMovedSecret(
  attrs: ReadonlySet<string>,
  changed: ReadonlySet<string>,
  valuesOf: (prop: string) => { oldValue: unknown; newValue: unknown } | undefined,
  attributesOf: (() => Readonly<Record<string, unknown>> | undefined) | undefined
): boolean {
  const recorded = attributesOf?.();
  if (recorded === undefined) return false;
  const masked = [...attrs].some(
    (attr) => Object.hasOwn(recorded, attr) && mentionsMask(recorded[attr])
  );
  return masked && [...changed].some((prop) => holdsSecret(valuesOf(prop)));
}

function holdsSecret(row: { oldValue: unknown; newValue: unknown } | undefined): boolean {
  return (
    row !== undefined &&
    [row.oldValue, row.newValue].some(
      (value) => mentionsMask(value) || valueMentionsDynamicReference(value)
    )
  );
}

export function inPlaceMoveVerdict(
  type: string,
  reads: ReadonlySet<string>,
  changed: ReadonlySet<string>,
  valuesOf: (prop: string) => { oldValue: unknown; newValue: unknown } | undefined,
  attributesOf?: () => Readonly<Record<string, unknown>> | undefined
): 'changed' | 'after-update' | 'unchanged' {
  const afterUpdate = [
    ...(Object.hasOwn(CC_IN_PLACE_UPDATE_DERIVED_ATTRS, type)
      ? CC_IN_PLACE_UPDATE_DERIVED_ATTRS[type]!
      : []),
    ...(Object.hasOwn(HAND_IN_PLACE_UPDATE_STATUS_ATTRS, type)
      ? HAND_IN_PLACE_UPDATE_STATUS_ATTRS[type]!
      : []),
    ...(refMovedByInPlaceUpdate(type)
      ? [...HAND_IN_PLACE_UPDATE_REVISION_ATTRS[type]!, REF_READ]
      : []),
  ];
  // `Object.hasOwn` on every table: the type is template text, and a bare `constructor` lookup
  // hits `Object`'s own.
  const derived = Object.hasOwn(IN_PLACE_UPDATE_DERIVED_ATTRS, type)
    ? IN_PLACE_UPDATE_DERIVED_ATTRS[type]
    : undefined;
  const prefixes = Object.hasOwn(IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES, type)
    ? IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES[type]
    : undefined;
  let deferred = false;
  for (const attr of reads) {
    if (attr === REF_READ && !afterUpdate.includes(attr)) continue;
    if (changed.has(attr)) return 'changed';
    if (derived?.has(attr) === true && !afterUpdate.includes(attr)) return 'changed';
    if (attributeMovedByChangedProperty(type, attr, changed, valuesOf, attributesOf?.())) {
      return 'changed';
    }
    if (prefixes?.some((prefix) => attr.startsWith(prefix)) === true) return 'changed';
    if (afterUpdate.includes(attr)) deferred = true;
  }
  return deferred ? 'after-update' : 'unchanged';
}

export function readsInPlaceMovedValue(
  value: unknown,
  changes: ReadonlyMap<string, ResourceChange>,
  conditions?: Readonly<Record<string, boolean>>,
  recordedAttributesOf?: (logicalId: string) => Readonly<Record<string, unknown>> | undefined
): boolean {
  const inPlaceUpdate = (id: string): ResourceChange | undefined => {
    const change = changes.get(id);
    if (change?.changeType !== 'UPDATE') return undefined;
    return (change.propertyChanges ?? []).some((pc) => pc.requiresReplacement) ? undefined : change;
  };
  for (const owner of computedGetAttOwners(value)) {
    if (inPlaceUpdate(owner) !== undefined) return true;
  }
  for (const [upstreamId, attrs] of extractGetAttRefs(value)) {
    const change = inPlaceUpdate(upstreamId);
    if (change === undefined) continue;
    const edits = (change.propertyChanges ?? [])
      .map((pc) => pc.path)
      .filter((p): p is string => typeof p === 'string');
    if (
      readsMovingAttribute(
        change.resourceType,
        attrs,
        edits.length > 0 ? new Set(edits) : undefined,
        (prop) => recordedAndDesiredOf(change, prop, changes, undefined, conditions),
        () => recordedAttributesOf?.(upstreamId)
      )
    ) {
      return true;
    }
  }
  return false;
}

export function computedGetAttOwners(value: unknown): string[] {
  const owners: string[] = [];
  const walk = (v: unknown): void => {
    if (v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      v.forEach(walk);
      return;
    }
    const getAtt = (v as Record<string, unknown>)['Fn::GetAtt'];
    if (Array.isArray(getAtt) && typeof getAtt[0] === 'string' && typeof getAtt[1] !== 'string') {
      owners.push(getAtt[0]);
    }
    Object.values(v).forEach(walk);
  };
  walk(value);
  return owners;
}

export function recordedAndDesiredOf(
  change: ResourceChange | undefined,
  prop: string,
  changes: ReadonlyMap<string, ResourceChange>,
  replaces?: (logicalId: string) => boolean,
  conditions?: Readonly<Record<string, boolean>>
): { oldValue: unknown; newValue: unknown } | undefined {
  const pc = change?.propertyChanges?.find((c) => c.path === prop);
  if (!pc) return undefined;
  // A same-deploy HA pair change may be resolved against the old count, so check the template
  // before narrowing.
  if (change?.resourceType === 'AWS::FSx::FileSystem' && prop === 'OntapConfiguration') {
    const template = change.desiredProperties?.[prop] ?? pc.newValue;
    const raw = conditions ? takenFnIfArms(template, conditions) : template;
    const hasCount = raw !== null && typeof raw === 'object' && 'HAPairs' in raw;
    const count = hasCount ? raw.HAPairs : raw;
    if (hasComputedGetAtt(count)) return { oldValue: pc.oldValue, newValue: raw };
    const refs = extractGetAttRefs(count);
    for (const [id, attrs] of refs) {
      if (replaces?.(id)) return { oldValue: pc.oldValue, newValue: raw };
      const source = changes.get(id);
      if (!source || source.changeType === 'NO_CHANGE') continue;
      const edits = source.propertyChanges ?? [];
      if (
        source.changeType !== 'UPDATE' ||
        edits.some((edit) => edit.requiresReplacement) ||
        readsMovingAttribute(
          source.resourceType,
          attrs,
          new Set(edits.map((edit) => edit.path)),
          (key) => edits.find((edit) => edit.path === key)
        )
      ) {
        return { oldValue: pc.oldValue, newValue: raw };
      }
    }
    // A promoted change's `newValue` is the unresolved bag, not a real edit.
    if (pc.inPlacePropagated || pc.replacementPropagated) {
      return { oldValue: pc.oldValue, newValue: hasCount ? pc.oldValue : raw };
    }
  }
  return { oldValue: pc.oldValue, newValue: pc.newValue };
}

export function hasComputedGetAtt(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const getAtt = (value as Record<string, unknown>)['Fn::GetAtt'];
  if (Array.isArray(getAtt) && (typeof getAtt[0] !== 'string' || typeof getAtt[1] !== 'string'))
    return true;
  return Object.values(value).some(hasComputedGetAtt);
}

export function extractGetAttRefs(value: unknown): Map<string, Set<string>> {
  const refs = new Map<string, Set<string>>();
  const add = (id: string, attr: string): void => {
    if (id.startsWith('AWS::')) return;
    let set = refs.get(id);
    if (!set) {
      set = new Set();
      refs.set(id, set);
    }
    set.add(attr);
  };
  const walk = (v: unknown): void => {
    if (v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      v.forEach(walk);
      return;
    }
    const obj = v as Record<string, unknown>;
    if ('Fn::GetAtt' in obj) {
      const ga = obj['Fn::GetAtt'];
      if (Array.isArray(ga) && typeof ga[0] === 'string' && typeof ga[1] === 'string') {
        add(ga[0], ga[1]);
      } else if (typeof ga === 'string') {
        const split = splitGetAttStringForm(ga);
        if (split) add(split.logicalId, split.attributeName);
      }
      return;
    }
    if ('Fn::Sub' in obj) {
      const sub = obj['Fn::Sub'];
      let body: string | undefined;
      let mapKeys: Set<string> | undefined;
      if (typeof sub === 'string') {
        body = sub;
      } else if (Array.isArray(sub) && typeof sub[0] === 'string') {
        body = sub[0];
        const vars = sub[1];
        if (vars && typeof vars === 'object' && !Array.isArray(vars)) {
          mapKeys = new Set(Object.keys(vars as Record<string, unknown>));
          Object.values(vars as Record<string, unknown>).forEach(walk);
        }
      }
      if (body !== undefined) {
        for (const m of body.matchAll(/\$\{(!)?([^}]+)\}/g)) {
          if (m[1] === '!') continue;
          const placeholder = m[2];
          if (!placeholder) continue;
          const id = subTarget(placeholder, mapKeys);
          if (id) add(id, id === placeholder ? REF_READ : placeholder.slice(id.length + 1));
        }
      }
      return;
    }
    if ('Ref' in obj && Object.keys(obj).length === 1) {
      if (typeof obj['Ref'] === 'string') add(obj['Ref'], REF_READ);
      return;
    }
    Object.values(obj).forEach(walk);
  };
  walk(value);
  return refs;
}
