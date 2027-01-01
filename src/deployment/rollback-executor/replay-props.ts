import { isDeepStrictEqual } from 'node:util';
import {
  engineReplacesOnAnyChange,
  resolvesTo,
} from '../../provisioning/secret-reference-immutable.js';
import { passProvenanceFor } from '../secret-redaction/reference-provenance.js';
import type { ResourceState } from '../../types/state.js';
import {
  holdsMaskLeaf,
  mentionsDynamicReference,
  valueMentionsDynamicReference,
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
  SECRET_MASK,
  type NoEchoCoordinate,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import { defineOwnKey } from '../../utils/own-keys.js';
import { refuseUnescapedReference } from '../intrinsic-resolver/dynamic-refs.js';
import { pointerTo, trimsOfLeaf } from '../trimmed-references.js';
import {
  ReplayResolvers,
  refuseUnprovenReplaySecret,
  resolveLeafByRegion,
} from './replay-secrets.js';
import { type FailedOperation, type RollbackExecutorContext } from './types.js';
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
  record?: unknown
): Promise<Record<string, unknown> | undefined> {
  if (props === undefined) return undefined;
  const recordedRegions = recordedReferenceRegions(record);
  const resolverContext: ResolverContext = {
    template: { Resources: {} },
    resources: {},
    recordedSecretValues: secrets,
  };
  const pins = new ReplayPins(record, resolvers, execCtx, logicalId);
  const provenance = referenceProvenanceOf(record);
  const walk = async (v: unknown, path: string, pointer: string): Promise<unknown> => {
    if (typeof v === 'string') {
      if (!mentionsDynamicReference(v)) return v;
      // Decide the region of every reference in this leaf before fetching any of them.
      refuseUnprovenReplaySecret(v, path, logicalId, execCtx, recordedRegions);
      const trims = trimsOfLeaf(provenance, v, pointer);
      const leafPins = await pins.forLeaf(v, recordedRegions);
      const filled = await resolveLeafByRegion(
        v,
        path,
        logicalId,
        execCtx,
        resolvers,
        {
          ...resolverContext,
          ...(leafPins !== undefined && { referencePins: leafPins }),
          ...(trims !== undefined && { referenceTrims: trims }),
        },
        recordedRegions
      );
      return refuseUnescapedReference(v, filled, leafPins);
    }
    if (Array.isArray(v)) {
      const out: unknown[] = new Array(v.length) as unknown[];
      for (let i = 0; i < v.length; i++) {
        out[i] = await walk(v[i], `${path}[${i}]`, pointerTo(pointer, i));
      }
      return out;
    }
    if (v !== null && typeof v === 'object') {
      // Use `defineOwnKey`: assigning a parsed `__proto__` key silently drops it. Keep a normal
      // prototype, since providers receive this object.
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v))
        defineOwnKey(
          out,
          k,
          await walk(val, path === '' ? k : `${path}.${k}`, pointerTo(pointer, k))
        );
      return out;
    }
    return v;
  };
  return (await walk(props, '', '/properties')) as Record<string, unknown>;
}

/** The marks of a failed operation's attempted bag, in the shape a record carries them. */
export function attemptedRecordOf(op: FailedOperation): unknown {
  return { referenceProvenance: op.attemptedReferenceProvenance };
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
  const stale = Object.keys(field).filter((token) =>
    readsRegenerated(token, field[token]!.region, resolvers, region)
  );
  if (stale.length === 0) return record;
  const out = { ...field };
  for (const token of stale) {
    const { region: recordedRegion, readVersions, trimmedAt } = field[token]!;
    const versions = passProvenanceFor(secrets, token)?.versions;
    out[token] =
      validateReferenceProvenance(token, {
        ...(recordedRegion !== undefined && { region: recordedRegion }),
        ...(versions !== undefined && { versions }),
        ...(versions !== undefined && readVersions !== undefined && { readVersions: versions }),
        ...(trimmedAt !== undefined && { trimmedAt }),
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
      if (!ok) {
        getLogger().warn(
          safeMsg`Rollback of ${this.logicalId} restores a secret reference at its current version, not the version its record names: that value is shorter than four characters, so cdkd could not keep it out of state.`
        );
      }
    } catch (err) {
      if (isDeliberateResolutionRefusal(err)) throw err;
      getLogger().warn(
        safeMsg`Rollback of ${this.logicalId} could not read a secret at the version its record names (it may have been deprecated or deleted); restoring the current value instead.`
      );
      ok = false;
    }
    this.verdicts.set(token, ok);
    return ok;
  }
}

/**
 * Call on the written bag only; a mask in `previousProperties` is harmless and must not block the
 * rollback.
 */
export function refuseMaskedReplayBaseline(
  props: Record<string, unknown> | undefined,
  logicalId: string,
  inert: readonly NoEchoCoordinate[] = []
): void {
  if (props === undefined || !holdsMaskLeaf(props)) return;
  if (inert.length > 0 && masksOnlyAt(props, inert)) return;
  throw new CdkdError(
    `Cannot roll ${shownLogicalId(logicalId)} back: its recorded baseline holds the redaction mask ` +
      `('${SECRET_MASK}'), so cdkd would write that literal to the live resource. There are ` +
      `five ways a baseline comes to hold it. (1) A NoEcho custom-resource value was resolved ` +
      `there: restore the property with ${proseQuoted(cdkdRemedy('cdkd deploy'))} AFTER forcing that custom resource to ` +
      `update (change one of its properties, e.g. a nonce), so its handler runs again and ` +
      `supplies the real value — an ordinary re-deploy leaves the resource unchanged, so the ` +
      `handler does not run and the mask stays. (2) The Fn::Base64 encoding of a secret value ` +
      `(a {{resolve:...}} dynamic reference under Fn::Base64, such as EC2 UserData), or another ` +
      `value an intrinsic derives from one (an Fn::Split piece), which ` +
      `cdkd never records: restore the property with a ${proseQuoted(cdkdRemedy('cdkd deploy'))} that changes this ` +
      `resource, which sends it the encoded value again — a re-deploy that leaves this ` +
      `resource unchanged sends it nothing. Every rollback to such a baseline refuses, so to ` +
      `end this, stop encoding the secret into the property (have the resource read the ` +
      `secret at run time instead — not by writing the secret's plaintext into the template, ` +
      `which cdkd would then record in state in the clear). (3) The value was SPLICED from a masked ` +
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

/**
 * `previous` with each replacement-only property at the restored value where both records spell the
 * same references (the record of an automatic rollback holds them resolved). An in-place update
 * never sent it, so AWS holds the restored version of the secret, not the later record's.
 */
export async function withUnsentReferences(
  resourceType: string,
  previous: Record<string, unknown> | undefined,
  desired: Readonly<Record<string, unknown>> | undefined,
  recorded: {
    readonly previous: Readonly<Record<string, unknown>> | undefined;
    readonly restored: Readonly<Record<string, unknown>> | undefined;
  }
): Promise<Record<string, unknown> | undefined> {
  if (previous === undefined || desired === undefined) return previous;
  let out = previous;
  for (const [key, value] of Object.entries(recorded.restored ?? {})) {
    if (!Object.hasOwn(desired, key) || isDeepStrictEqual(previous[key], desired[key])) continue;
    if (!valueMentionsDynamicReference(value)) continue;
    if (!resolvesTo(value, recorded.previous?.[key])) continue;
    if (!(await engineReplacesOnAnyChange(resourceType, key))) continue;
    if (out === previous) out = { ...previous };
    defineOwnKey(out, key, desired[key]);
  }
  return out;
}
