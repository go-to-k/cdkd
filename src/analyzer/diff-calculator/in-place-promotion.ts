import { subTarget } from '../../utils/sub-target.js';
import { CC_IN_PLACE_UPDATE_DERIVED_ATTRS } from './in-place-cc-derived-attrs.generated.js';
import { takenFnIfArms } from '../../deployment/recreate-target-readers.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceChange, PropertyChange } from '../../types/state.js';
import { splitGetAttStringForm } from '../../deployment/secret-redaction.js';
import type { DiffCalculator } from '../diff-calculator.js';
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
  siblingsOf,
} from './shared.js';

/**
 * Promote NO_CHANGE dependents of an IN-PLACE update whose referenced ATTRIBUTE
 * either names a changed property (bug-hunt 2026-06-29) OR is a derived
 * read-only attribute the update side-effects (issue #985).
 *
 * Distinct from `promoteReplacementDependents`: a replacement changes the
 * physical id, so any reference is affected. An in-place update changes only
 * specific properties, so a dependent is affected in one of two ways when it
 * reads (via `Fn::GetAtt[Up, Attr]` or `Fn::Sub`'s `${Up.Attr}`) an attribute
 * of an updated `Up`:
 *   1. `Attr` NAMES a property that CHANGED in `Up`'s update (e.g. an SSM
 *      Parameter `Value` embedded in a downstream `Fn::Sub`); or
 *   2. `Attr` is a DERIVED read-only attribute of `Up`'s type that an in-place
 *      update side-effects even though it is not a template property — the
 *      per-type {@link IN_PLACE_UPDATE_DERIVED_ATTRS} allow list (issue #985;
 *      e.g. `AWS::EC2::LaunchTemplate.LatestVersionNumber`, which an
 *      `autoscaling.AutoScalingGroup` reads for its `LaunchTemplate.Version`);
 *      or
 *   3. `Attr` starts with a derived-attribute PREFIX of `Up`'s type — the
 *      {@link IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES} table (issue #3631; a
 *      nested stack's `Outputs.<Key>`); or
 *   4. `Up` is a custom resource, whose attributes are all its handler's
 *      response `Data` (go-to-k/cdkd#3662), and whose `Ref` — the physical
 *      id — its handler may also change on an Update by returning a new
 *      `PhysicalResourceId` (go-to-k/cdkd#3722); or
 *   5. `Up` is a template PARAMETER in `freshParameters`, read by `Ref` or
 *      `${Param}` (go-to-k/cdkd#3717); or
 *   6. `Up`'s type keeps a revision ARN an update can move, and its `Ref` is
 *      that ARN ({@link refMovedByInPlaceUpdate}, go-to-k/cdkd#7285: a Batch
 *      job definition).
 * (Any other `Ref` resolves to a value an in-place update keeps, so
 * Ref-only dependents of other types are left NO_CHANGE — an S3 Tables
 * Table renamed in place among them, whose `Ref` is its unchanged TableARN
 * (go-to-k/cdkd#5316); likewise a GetAtt of a computed attribute NOT in the
 * allow list, e.g. a Lambda `Arn` on a Description edit.)
 *
 * Promotion is safe even when speculative: the deploy engine re-resolves the
 * promoted resource against the in-flight state and skips the provider call
 * when nothing actually changed. Each synthetic change is marked
 * `inPlacePropagated`, and its `requiresReplacement` is a ceiling the engine
 * lowers when the resolved value equals the record, so an unmoved value never
 * replaces a reader that another edit sent to the provider.
 *
 * One pass is single-hop: `changedPropsByUpstream` is frozen at entry, so a
 * chain `A(in-place) -> B(reads A's changed attr) -> C(reads B's now-changed
 * attr)` promotes B but not C. `calculateDiff` re-runs it to a fixpoint, and
 * the pass after B's promotion sees B as an in-place UPDATE.
 *
 * A dependent reading a MASKED attribute (a `NoEcho` custom resource's
 * value, persisted `***`, issue #2274) is promoted like any other
 * (go-to-k/cdkd#3662). The engine takes its no-change skip BEFORE refusing a
 * redacted read, so a guess whose resolved bag equals the record, mask
 * included, sends nothing; a fresh `NoEcho` value never takes that skip, so
 * one the upstream re-minted in this run reaches AWS. What is left is the
 * refusal's own case: a promoted dependent whose OTHER reads moved while the
 * masked value was not re-minted fails loudly, as an update of it with a
 * changed property already did, rather than keeping the stale values.
 *
 * @returns whether any synthetic PropertyChange was added (the caller's
 *          fixpoint signal).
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
  conditions?: Readonly<Record<string, boolean>>
): boolean {
  // Per upstream UPDATE: the set of top-level property names that changed.
  const changedPropsByUpstream = new Map<string, Set<string>>();
  // Per upstream in-place UPDATE: its resource type, used to look up the
  // derived-attribute allow list (issue #985). Populated for every UPDATE
  // that is NOT a replacement — a replaced upstream is already handled by
  // promoteReplacementDependents, and its dependents must not be double-promoted.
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

  for (const [dependentId, perProp] of rawGetAttRefs) {
    const resource = desiredTemplate.Resources[dependentId];
    if (!resource || resource.Type === 'AWS::CDK::Metadata') continue;
    const change = changes.get(dependentId);
    if (!change) continue;
    // CREATE resolves fresh at provision time; DELETE is going away.
    if (change.changeType !== 'NO_CHANGE' && change.changeType !== 'UPDATE') continue;

    const existingPaths = new Set((change.propertyChanges ?? []).map((pc) => pc.path));
    const syntheticChanges: PropertyChange[] = [];

    for (const [propKey, getAttRefs] of perProp) {
      // Already diffed on its own: matched below only to mark its `newValue`
      // as resolved against a value that may move (go-to-k/cdkd#6078).
      const ownChange = existingPaths.has(propKey);
      // Which upstreams + attributes does this property read via GetAtt / Sub?
      let matched = false;
      // The upstream whose attribute moves, for a nested ceiling (go-to-k/cdkd#8609).
      const matchedUpstreams: string[] = [];
      // Set when ONLY arm 5 (a `NoEcho` parameter) promoted the reader.
      let matchedNoEcho = false;
      for (const [upstreamId, attrs] of getAttRefs) {
        if (upstreamId === dependentId) continue; // self-reference defense
        if (
          readsMovingAttribute(
            inPlaceUpdateTypeByUpstream.get(upstreamId),
            attrs,
            changedPropsByUpstream.get(upstreamId),
            (prop) =>
              recordedAndDesiredOf(changes.get(upstreamId), prop, changes, replaces, conditions),
            () => recordedAttributesOf?.(upstreamId)
          )
        ) {
          matched = true;
          matchedUpstreams.push(upstreamId);
          break;
        }
        // Arm 5 (go-to-k/cdkd#3717): a `Ref` to a PARAMETER carrying a
        // `NoEcho` value supplied in this deploy. Its diff side is `***`
        // against a recorded `***`, so only this promotion reaches the
        // engine, which re-resolves the reader and compares for itself.
        // go-to-k/cdkd#4043: noted, not matched yet, so a LATER upstream
        // matching another arm still marks the reader an ordinary propagation.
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
      if (ownChange) {
        // A `NoEcho`-only match has `***` on both sides already; nothing to mark.
        if (matched) markNewValueKnownAfterDeploy(change, propKey);
        continue;
      }
      if (noEchoPromoted) matched = true;
      if (!matched) continue;

      syntheticChanges.push({
        path: propKey,
        oldValue: change.currentProperties?.[propKey],
        newValue: change.desiredProperties?.[propKey],
        // Re-evaluate the dependent's own replacement rules: if the referencing
        // property is immutable for its type, the dependent is replaced too.
        // A CEILING (go-to-k/cdkd#3662): the engine drops it when the
        // resolved value turns out equal to the record, which for arms 3 and
        // 4 is the common case (the output or the handler's `Data` did not
        // move) and which a same-deploy edit elsewhere on the reader must not
        // turn into a destroy + recreate. A type the registry does not
        // classify falls back to the CFn schema (go-to-k/cdkd#3803).
        ...this.syntheticCeiling(
          change.resourceType,
          propKey,
          syntheticCreateOnlyPaths,
          {
            value: resource.Properties?.[propKey],
            upstreams: matchedUpstreams,
            typeOf: (logicalId) => desiredTemplate.Resources[logicalId]?.Type,
            writeOnlyThroughReferences: false,
          },
          siblingsOf(change)
        ),
        inPlacePropagated: true,
        // go-to-k/cdkd#4043: only a `NoEcho` parameter's value may have
        // moved, which the engine settles by a readback and never replaces
        // on (maintainer decision 1); approval and the destructive report
        // do not count it.
        ...(noEchoPromoted && { noEchoPromoted: true as const }),
      });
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

/** Apply the same movement rules to a direct read and to a nested HA pair count. */
function readsMovingAttribute(
  upstreamType: string | undefined,
  attrs: ReadonlySet<string>,
  changedProps: ReadonlySet<string> | undefined,
  valuesOf: (prop: string) => { oldValue: unknown; newValue: unknown } | undefined,
  attributesOf?: () => Readonly<Record<string, unknown>> | undefined
): boolean {
  if (upstreamType === undefined) {
    // Arm 1 only: with no type, no table answers.
    return changedProps !== undefined && [...attrs].some((attr) => changedProps.has(attr));
  }
  // Arm 4 (go-to-k/cdkd#3662): EVERY attribute of a custom resource. Its
  // attributes are the handler's response `Data`, which an in-place
  // update re-runs, and none of them is a template property, so the
  // other arms never see one. Speculative like arm 3: the engine
  // re-resolves the reader against what the handler returned and skips it
  // when nothing moved, except for a `NoEcho` value, whose `***` compares
  // equal to any other. The same holds for its `Ref` (go-to-k/cdkd#3722):
  // the handler may answer an Update with a new `PhysicalResourceId`.
  if (
    upstreamType.startsWith('Custom::') ||
    upstreamType === 'AWS::CloudFormation::CustomResource'
  ) {
    return true;
  }
  return (
    inPlaceMoveVerdict(upstreamType, attrs, changedProps ?? new Set(), valuesOf, attributesOf) !==
    'unchanged'
  );
}

/**
 * go-to-k/cdkd#8790: whether an in-place update of a `type` resource (not a
 * custom resource: arm 4 is each caller's) that changed `changed` may move
 * one of `reads` (attribute names, or `REF_READ`). The ONE rule behind the
 * diff's promotion of a same-stack reader, its cross-stack preview, and the
 * deploy's export-change guard (`export-change-guard.ts`); a copy per caller
 * let them disagree (#8789).
 *
 * - `changed`: a read is a known move. Arm 1, the read names a changed
 *   property; arm 2, a derived attribute any in-place update side-effects
 *   (issue #985); arm 2b, one a NAMED property moves (go-to-k/cdkd#6913);
 *   arm 3, a derived attribute family by prefix (issue #3631).
 * - `after-update`: no known move, but a read only the update's result can
 *   judge: a generated Cloud Control row or an SDK operational status
 *   (go-to-k/cdkd#7007), or a revision ARN and the type's `Ref` (arm 6,
 *   go-to-k/cdkd#7285). The diff counts it as a move; the guard compares
 *   the value the update recorded.
 */
export function inPlaceMoveVerdict(
  type: string,
  reads: ReadonlySet<string>,
  changed: ReadonlySet<string>,
  valuesOf: (prop: string) => { oldValue: unknown; newValue: unknown } | undefined,
  // go-to-k/cdkd#7575: the upstream record's attributes, for a move test.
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
  // `Object.hasOwn` on every table: the type is template text, and a bare
  // lookup of `constructor` answers with `Object`'s own function.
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
    // Arm 3 is always speculative: which outputs move is the child deploy's
    // to decide. A reader of a `NoEcho` output is promoted too
    // (go-to-k/cdkd#3662).
    if (prefixes?.some((prefix) => attr.startsWith(prefix)) === true) return 'changed';
    if (afterUpdate.includes(attr)) deferred = true;
  }
  return deferred ? 'after-update' : 'unchanged';
}

/**
 * go-to-k/cdkd#8789: whether `value` (a stack output's `Value`) reads an
 * attribute or physical id that an IN-PLACE update in `changes` may move, by
 * the same arms that promote a same-stack reader ({@link readsMovingAttribute}).
 * The cross-stack preview asks it, so a consumer reading such an output
 * through `Fn::ImportValue` / `Fn::GetStackOutput` sees what a same-stack
 * reader of the attribute sees. A replaced or created upstream is the
 * caller's own case. A computed `Fn::GetAtt` (its attribute an intrinsic)
 * counts when its owner is updated in place: no static attribute proves it
 * stable.
 */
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

/** The owners of every `Fn::GetAtt` whose attribute is not a literal string. */
function computedGetAttOwners(value: unknown): string[] {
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

/**
 * The recorded and desired values of `prop` in an upstream UPDATE, for the
 * value tests of `IN_PLACE_UPDATE_ATTR_MOVE_TESTS`; `undefined` when the change
 * carries no entry for it.
 */
export function recordedAndDesiredOf(
  change: ResourceChange | undefined,
  prop: string,
  changes: ReadonlyMap<string, ResourceChange>,
  replaces?: (logicalId: string) => boolean,
  conditions?: Readonly<Record<string, boolean>>
): { oldValue: unknown; newValue: unknown } | undefined {
  const pc = change?.propertyChanges?.find((c) => c.path === prop);
  if (!pc) return undefined;
  // A real maintenance edit can leave a simultaneous HA expansion resolved
  // against the old pair count. Check the template before narrowing the move,
  // independently of which reader the promotion pass visits first.
  if (change?.resourceType === 'AWS::FSx::FileSystem' && prop === 'OntapConfiguration') {
    const template = change.desiredProperties?.[prop] ?? pc.newValue;
    const raw = conditions ? takenFnIfArms(template, conditions) : template;
    // A reference in another member (for example a maintenance window)
    // cannot move the addresses. A whole-object intrinsic can.
    const hasCount = raw !== null && typeof raw === 'object' && 'HAPairs' in raw;
    const count = hasCount ? raw.HAPairs : raw;
    // A computed attribute has no static read set. Do not narrow it to
    // the count resolved before the referenced resource has been updated.
    if (hasComputedGetAtt(count)) return { oldValue: pc.oldValue, newValue: raw };
    const refs = extractGetAttRefs(count);
    for (const [id, attrs] of refs) {
      // A forced replacement can leave the source row at NO_CHANGE.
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
    // A synthetic edit has no difference of its own. Its newValue is the
    // unresolved bag, even when only the maintenance window was promoted.
    // Ordinary parameter changes already appear in the resolved diff.
    // An unreadable count stays speculative in ontapHaPairsChange. A masked
    // sibling (e.g. the admin password) says nothing about the count.
    if (pc.inPlacePropagated || pc.replacementPropagated) {
      // The selected configuration may omit HAPairs entirely. Pass that
      // omission through, keeping an unresolved whole-object intrinsic unknown.
      return { oldValue: pc.oldValue, newValue: hasCount ? pc.oldValue : raw };
    }
  }
  return { oldValue: pc.oldValue, newValue: pc.newValue };
}

// A computed GetAtt can read a different attribute than a literal GetAtt
// of the same owner in this expression. The static read set cannot prove stability.
export function hasComputedGetAtt(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const getAtt = (value as Record<string, unknown>)['Fn::GetAtt'];
  if (Array.isArray(getAtt) && (typeof getAtt[0] !== 'string' || typeof getAtt[1] !== 'string'))
    return true;
  return Object.values(value).some(hasComputedGetAtt);
}

/**
 * Extract `Fn::GetAtt` / `Fn::Sub`-`${X.Attr}` references from a property value
 * as a map of `referencedLogicalId -> set of referenced attribute names`.
 * A plain `Ref` (and a dot-less `${X}`) is recorded under the
 * {@link REF_READ} name, which only the custom-resource, fresh-parameter and
 * revision-ARN arms of the in-place pass read (go-to-k/cdkd#3717 / #3722 /
 * #7285). Recurses into arrays / objects so
 * intrinsics nested inside `Fn::Sub`'s variable map / `Fn::Join` etc. are seen.
 */
export function extractGetAttRefs(value: unknown): Map<string, Set<string>> {
  const refs = new Map<string, Set<string>>();
  const add = (id: string, attr: string): void => {
    if (id.startsWith('AWS::')) return; // pseudo parameter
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
        // The STRING spelling (`!GetAtt A.B`), split by the resolver's own
        // rule, so `Child.Outputs.Foo` reads as `Child` / `Outputs.Foo`.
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
          if (m[1] === '!') continue; // literal escape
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
