import type { MaskedSource } from '../../types/state/resource-state.js';
import { injectiveKey } from '../../state/record-keys.js';
import { passProvenanceFor } from '../secret-redaction/reference-provenance.js';
import type { ResourceState } from '../../types/state.js';
import {
  holdsMaskLeaf,
  isMaskLeaf,
  mentionsDynamicReference,
  mentionsMask,
} from '../secret-redaction/recorded-secrecy.js';
import {
  cdkdRemedy,
  commandHole,
  pasteableCommand,
  proseQuoted,
} from '../../utils/pasteable-command.js';
import { CdkdError } from '../../utils/error-handler.js';
import {
  recordedReferenceRegions,
  referenceProvenanceOf,
  validateReferenceProvenance,
  withReferenceProvenance,
} from '../reference-provenance-record.js';
import { type ResolverContext } from '../intrinsic-function-resolver.js';
import { isDeliberateResolutionRefusal } from '../intrinsic-resolver/context.js';
import { resolveDynamicReferences } from '../intrinsic-resolver/dynamic-refs.js';
import { classifyRecordedSecretRegion } from '../secret-region-classification.js';
import { getLogger } from '../../utils/logger.js';
import { safeMsg } from '../../utils/display-safe.js';
import {
  dynamicReferenceTokens,
  MIN_NEEDLE_LENGTH,
  recordDerivedMaskOnlyValue,
  SECRET_MASK,
  type NoEchoCoordinate,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import {
  isKnownText,
  noteSecretSource,
  showsHiddenParts,
  spelledSource,
} from '../secret-redaction/masked-sources.js';
import {
  comparableSourcesOf,
  maskedSourceAt,
  rebuildText,
} from '../secret-redaction/masked-sources/records.js';
import { publicTextOf } from '../moved-source-reads.js';
import { valueAtCoordinate } from '../secret-redaction/noecho-leaves.js';
import { secretResendOf } from '../secret-resends.js';
import { defineOwnKey } from '../../utils/own-keys.js';
import {
  ReplayResolvers,
  refuseUnprovenReplaySecret,
  resolveLeafByRegion,
} from './replay-secrets.js';
import { type RollbackExecutorContext } from './types.js';
import { shownLogicalId } from './messages.js';
import { masksOnlyAt } from './replay-noecho.js';
import { leafReadsSecret, namesSecretOf } from './regenerated-secrets.js';

/**
 * Journal and state hold `{{resolve:...}}` expressions: send providers plaintext, and record it in
 * `secrets` to redact the persisted record.
 */
export async function resolveReplayProps(
  props: Record<string, unknown> | undefined,
  resolvers: ReplayResolvers,
  secrets: RecordedSecretValues,
  execCtx: RollbackExecutorContext,
  logicalId: string,
  record?: unknown,
  /**
   * For the baseline side only: the current side keeps its mask, which may stand for another value.
   */
  rebuildMasked = false
): Promise<Record<string, unknown> | undefined> {
  if (props === undefined) return undefined;
  const held = rebuildMasked ? execCtx.heldValuesFor?.(logicalId) : undefined;
  const recordedRegions = recordedReferenceRegions(record);
  const resolverContext: ResolverContext = {
    template: { Resources: {} },
    resources: {},
    recordedSecretValues: secrets,
  };
  const pins = new ReplayPins(record, resolvers, execCtx, logicalId);
  const hidden = rebuildMasked ? hiddenPaths(props, record) : [];
  const sourceAt = (at: readonly (string | number)[]) =>
    maskedSourceAt(record, ['properties', ...at]);
  const rebuild = async (at: readonly (string | number)[]): Promise<string | undefined> => {
    const source = rebuildMasked ? sourceAt(at) : undefined;
    if (source === undefined) return undefined;
    try {
      const text = await rebuildText(source, ({ ref, version, region }) =>
        pins.read(ref, version, region)
      );
      // The cut of a text that hides a secret may give public text.
      if (publicTextOf(source) === text) return text;
      recordDerivedMaskOnlyValue(secrets, text);
      noteSecretSource(text, source);
      return text;
    } catch (err) {
      if (isDeliberateResolutionRefusal(err)) throw err;
      getLogger().warn(
        safeMsg`Rollback of ${logicalId} could not read a secret at the version its record names (it may have been deprecated or deleted).`
      );
      return undefined;
    }
  };
  const walk = async (
    v: unknown,
    path: string,
    at: readonly (string | number)[] = []
  ): Promise<unknown> => {
    if (typeof v === 'string') {
      // The text shows all that its recipe says: its references are resolved as in any other.
      const source = rebuildMasked ? sourceAt(at) : undefined;
      if (mentionsMask(v) && !(source !== undefined && showsAll(source, v))) {
        const rebuilt = await rebuild(at);
        if (rebuilt !== undefined) return rebuilt;
        // Resolving the references beside a hidden text would pass it for the user's own.
        if (hidden.some((hiddenAt) => hiddenAt.every((name, i) => name === at[i]))) return v;
      }
      if (!mentionsDynamicReference(v)) return v;
      // Decide the region of every reference in this leaf before fetching any of them.
      refuseUnprovenReplaySecret(v, path, logicalId, execCtx, recordedRegions);
      const leafPins = await pins.forLeaf(v, recordedRegions);
      return await resolveLeafByRegion(
        v,
        path,
        logicalId,
        execCtx,
        resolvers,
        leafPins === undefined ? resolverContext : { ...resolverContext, referencePins: leafPins },
        recordedRegions
      );
    }
    if (Array.isArray(v)) {
      const out: unknown[] = new Array(v.length) as unknown[];
      for (let i = 0; i < v.length; i++) out[i] = await walk(v[i], `${path}[${i}]`, [...at, i]);
      return out;
    }
    if (v !== null && typeof v === 'object') {
      // Use `defineOwnKey`: assigning a parsed `__proto__` key silently drops it. Keep a normal
      // prototype, since providers receive this object.
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v))
        defineOwnKey(out, k, await walk(val, path === '' ? k : `${path}.${k}`, [...at, k]));
      return out;
    }
    return v;
  };
  const resolved = (await walk(props, '')) as Record<string, unknown>;
  for (const [key, value] of held ?? []) {
    if (!Object.hasOwn(resolved, key)) continue;
    defineOwnKey(resolved, key, withHeldLeaves(resolved[key], value, secrets));
  }
  return resolved;
}

/**
 * `held` only where the record is masked. Another shape, or a value too short to be masked again
 * in the restored record, is left for the refusal.
 */
function withHeldLeaves(value: unknown, held: unknown, secrets: RecordedSecretValues): unknown {
  if (isMaskLeaf(value)) {
    if (
      typeof held !== 'string' ||
      held.length < MIN_NEEDLE_LENGTH ||
      holdsMaskLeaf(held) ||
      mentionsDynamicReference(held)
    ) {
      return value;
    }
    recordDerivedMaskOnlyValue(secrets, held);
    return held;
  }
  if (Array.isArray(value)) {
    return Array.isArray(held) && held.length === value.length
      ? value.map((item, i) => withHeldLeaves(item, held[i], secrets))
      : value;
  }
  if (value === null || typeof value !== 'object') return value;
  if (held === null || typeof held !== 'object' || Array.isArray(held)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    defineOwnKey(
      out,
      key,
      Object.hasOwn(held, key)
        ? withHeldLeaves(item, (held as Record<string, unknown>)[key], secrets)
        : item
    );
  }
  return out;
}

function readsRegenerated(
  token: string,
  recordedRegion: string | undefined,
  resolvers: ReplayResolvers,
  region: string
): boolean {
  return (
    leafReadsSecret(token, resolvers.regeneratedSecrets) &&
    namesSecretOf(token, recordedRegion, region)
  );
}

/**
 * A restored record must name the version the restore sent, not the one from before the deploy: a
 * later rollback pins the version it names, and would send a value the secret no longer holds.
 */
export function withRegeneratedVersions(
  record: ResourceState,
  resolvers: ReplayResolvers,
  secrets: RecordedSecretValues,
  region: string
): ResourceState {
  const field = referenceProvenanceOf(record) ?? {};
  const stale = Object.keys(field).filter(
    (token) =>
      readsRegenerated(token, field[token]!.region, resolvers, region) ||
      (field[token]!.versions ?? []).some((version) =>
        resolvers.unusableVersions.has(injectiveKey(token, version))
      )
  );
  if (stale.length === 0) return record;
  const out = { ...field };
  for (const token of stale) {
    const { region: recordedRegion, readVersions } = field[token]!;
    const versions = passProvenanceFor(secrets, token)?.versions;
    out[token] =
      validateReferenceProvenance(token, {
        ...(recordedRegion !== undefined && { region: recordedRegion }),
        ...(versions !== undefined && { versions }),
        ...(versions !== undefined && readVersions !== undefined && { readVersions: versions }),
      }) ?? {};
  }
  return withReferenceProvenance(record, out);
}

class ReplayPins {
  private readonly recorded = new Map<string, string>();
  private readonly verdicts = new Map<string, boolean>();
  private readonly resolvers: ReplayResolvers;
  private readonly execCtx: RollbackExecutorContext;
  private readonly logicalId: string;

  constructor(
    record: unknown,
    resolvers: ReplayResolvers,
    execCtx: RollbackExecutorContext,
    logicalId: string
  ) {
    this.resolvers = resolvers;
    this.execCtx = execCtx;
    this.logicalId = logicalId;
    const field = referenceProvenanceOf(record);
    for (const [token, entry] of Object.entries(field ?? {})) {
      if (entry.versions?.length === 1) this.recorded.set(token, entry.versions[0]!);
    }
  }

  /** The secret at the version the deploy that sent it read. */
  async read(ref: string, version: string, region: string | undefined): Promise<string> {
    if (readsRegenerated(ref, region, this.resolvers, this.execCtx.region)) {
      throw new Error('the secret was regenerated');
    }
    const text = await resolveDynamicReferences(
      region === undefined ? this.resolvers.primary : this.resolvers.forRecordedRegion(region),
      ref,
      {
        template: { Resources: {} },
        resources: {},
        recordedSecretValues: new Map(),
        provenanceSuppressed: true,
        referencePins: new Map([[ref, version]]),
      }
    );
    if (text === ref) throw new Error('the reference was not resolved');
    return text;
  }

  async forLeaf(
    leaf: string,
    recordedRegions: ReadonlyMap<string, string> | undefined
  ): Promise<ReadonlyMap<string, string> | undefined> {
    if (this.recorded.size === 0) return undefined;
    let out: Map<string, string> | undefined;
    for (const token of dynamicReferenceTokens(leaf)) {
      const pin = this.recorded.get(token);
      if (pin === undefined) continue;
      const foreign = recordedRegions?.get(token);
      if (readsRegenerated(token, foreign, this.resolvers, this.execCtx.region)) continue;
      if (!(await this.usable(token, pin, recordedRegions))) continue;
      (out ??= new Map()).set(token, pin);
    }
    return out;
  }

  private async usable(
    token: string,
    pin: string,
    recordedRegions: ReadonlyMap<string, string> | undefined
  ): Promise<boolean> {
    const known = this.verdicts.get(token);
    if (known !== undefined) return known;
    const verdict = classifyRecordedSecretRegion(
      token,
      this.execCtx.region,
      this.execCtx.importedProducerRegions,
      recordedRegions
    );
    if (verdict.kind === 'ambiguous') return false;
    const resolver =
      verdict.kind === 'named-region'
        ? this.resolvers.forRegion(verdict.region)
        : verdict.kind === 'recorded-region'
          ? this.resolvers.forRecordedRegion(verdict.region)
          : this.resolvers.primary;
    let ok: boolean;
    // Read unpinned first: a pin equal to the current version then shares its cache entry and
    // keeps the token's resolved pair.
    try {
      await resolveDynamicReferences(resolver, token, {
        template: { Resources: {} },
        resources: {},
        recordedSecretValues: new Map(),
        provenanceSuppressed: true,
      });
    } catch (err) {
      if (isDeliberateResolutionRefusal(err)) throw err;
    }
    try {
      const served = await resolveDynamicReferences(resolver, token, {
        template: { Resources: {} },
        resources: {},
        recordedSecretValues: new Map(),
        provenanceSuppressed: true,
        referencePins: new Map([[token, pin]]),
      });
      ok = mentionsDynamicReference(served) || served.length >= MIN_NEEDLE_LENGTH;
      if (!ok && this.resolvers.warnsFirst('short', this.logicalId, token, pin)) {
        getLogger().warn(
          safeMsg`Rollback of ${this.logicalId} restores a secret reference at its current version, not the version its record names: that value is shorter than four characters, so cdkd could not keep it out of state.`
        );
      }
    } catch (err) {
      if (isDeliberateResolutionRefusal(err)) throw err;
      if (this.resolvers.warnsFirst('gone', this.logicalId, token, pin)) {
        getLogger().warn(
          safeMsg`Rollback of ${this.logicalId} could not read a secret at the version its record names (it may have been deprecated or deleted); restoring the current value instead.`
        );
      }
      ok = false;
    }
    if (!ok) this.resolvers.unusableVersions.add(injectiveKey(token, pin));
    this.verdicts.set(token, ok);
    return ok;
  }
}

/** Whether `text` is what `source` spells, or the public text it cuts, with nothing hidden. */
const showsAll = (source: MaskedSource, text: unknown): boolean => {
  const spelled = spelledSource(source);
  return spelled === text || publicTextOf(source) === text;
};

/** An older record may hold the value of a hidden part itself. */
const showsValue = (source: MaskedSource, text: unknown): boolean =>
  showsAll(source, text) ||
  (typeof text === 'string' && !mentionsDynamicReference(text) && showsHiddenParts(source, text));

/** Where `record` hides a text of `props`. */
function hiddenPaths(
  props: Record<string, unknown>,
  record: unknown
): ReadonlyArray<ReadonlyArray<string | number>> {
  const hidden = comparableSourcesOf((record ?? {}) as { maskedSources?: unknown }).flatMap(
    ({ path: [bag, ...at], source }) =>
      bag === 'properties' && !showsValue(source, valueAtCoordinate(props, at)) ? [at] : []
  );
  const marked = Object.keys(props).filter(
    (key) => secretResendOf(record as ResourceState | undefined, key) !== undefined
  );
  return [...hidden, ...marked.map((key) => [key])];
}

/** Whether `props` still holds the mask inside longer text where `record` hides one. */
function hidesTextInside(
  props: Record<string, unknown>,
  record: ResourceState | undefined
): boolean {
  return hiddenPaths(props, record).some((at) => {
    const text = valueAtCoordinate(props, at);
    return !holdsMaskLeaf(text) && keepsHiddenText(text, valueAtCoordinate(record?.properties, at));
  });
}

/** What was rebuilt or resolved may hold a mask the user wrote. */
function keepsHiddenText(value: unknown, recorded: unknown): boolean {
  if (typeof value === 'string') {
    return value === recorded && mentionsMask(value) && !isKnownText(value);
  }
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(
    ([name, item]) =>
      recorded !== null &&
      typeof recorded === 'object' &&
      Object.hasOwn(recorded, name) &&
      keepsHiddenText(item, (recorded as Record<string, unknown>)[name])
  );
}

/**
 * Call on the written bag only; a mask in `previousProperties` is harmless and must not block the
 * rollback.
 */
export function refuseMaskedReplayBaseline(
  props: Record<string, unknown> | undefined,
  logicalId: string,
  inert: readonly NoEchoCoordinate[] = [],
  record?: ResourceState
): void {
  if (props === undefined) return;
  if (!hidesTextInside(props, record)) {
    if (!holdsMaskLeaf(props)) return;
    if (inert.length > 0 && masksOnlyAt(props, inert)) return;
  }
  throw new CdkdError(
    `Cannot roll ${shownLogicalId(logicalId)} back: its recorded baseline holds the redaction mask ` +
      `('${SECRET_MASK}'), so cdkd would write that literal to the live resource. There are ` +
      `five ways a baseline comes to hold it. (1) A NoEcho custom-resource value was resolved ` +
      `there: restore the property with ${proseQuoted(cdkdRemedy('cdkd deploy'))} AFTER forcing that custom resource to ` +
      `update (change one of its properties, e.g. a nonce), so its handler runs again and ` +
      `supplies the real value — an ordinary re-deploy leaves the resource unchanged, so the ` +
      `handler does not run and the mask stays. (2) The Fn::Base64 encoding of a secret value ` +
      `(a {{resolve:...}} dynamic reference under Fn::Base64, such as EC2 UserData), or another ` +
      `value an intrinsic derives from one (an Fn::Split piece), where the record does not say ` +
      `which version of the secret it was made from (an earlier cdkd wrote it, or a part of it ` +
      `is a NoEcho value): restore the property with a ${proseQuoted(cdkdRemedy('cdkd deploy'))} that changes this ` +
      `resource, which sends it the encoded value again — a re-deploy that leaves this ` +
      `resource unchanged sends it nothing. That deploy records the version, where every part ` +
      `comes from a {{resolve:...}} reference, and a later rollback restores the value. With a ` +
      `NoEcho part every rollback refuses: to end this, stop encoding the secret into the ` +
      `property (have the resource read the secret at run time instead — not by writing the ` +
      `secret's plaintext into the template, which cdkd would then record in state in the ` +
      `clear). (3) The value was SPLICED from a masked ` +
      `record of ANOTHER resource — by 'cdkd orphan --force', or by 'cdkd import' resolving ` +
      `an Fn::GetAtt or a Ref over a value the Cloud Control fallback had masked. Repair the ` +
      `record that HOLDS the mask (${
        pasteableCommand('cdkd import', [
          { hole: 'stack' },
          { literal: `--resource ${commandHole('logicalId')}=${commandHole('physicalId')}` },
          { literal: '--force' },
        ]).command
      }, granting cloudformation:DescribeType ` +
      `first if the import warned that it could not read the schema), then re-run whichever ` +
      `command wrote this property. (4) A NoEcho template parameter's value, which cdkd ` +
      `stores only as the mask: restore the property with ${proseQuoted(cdkdRemedy('cdkd deploy'))}, which sends the ` +
      `parameter's value again. (5) Two secret values cdkd resolved overlap inside the value, ` +
      `so no single {{resolve:...}} reference renders it and cdkd stored the mask rather than ` +
      `part of a secret: restore the property with a ${proseQuoted(cdkdRemedy('cdkd deploy'))} that changes this resource, ` +
      `which sends it the value again. Every rollback to such a baseline refuses while the two ` +
      `values still overlap there, so to end this, change the property (or rotate one of the ` +
      `secrets) so that they no longer overlap. See https://github.com/go-to-k/cdkd/issues/2449.`,
    'ROLLBACK_REDACTED_BASELINE'
  );
}
