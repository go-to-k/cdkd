import { renderStatefulReason } from '../../provisioning/stateful-types.js';
import { recordedProtectionNote } from '../../provisioning/recorded-protection.js';
import { CC_BROKEN_REASON } from '../../provisioning/provider-registry.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { plainIdentOr } from '../../utils/display-safe.js';
import { type RecreateTargetsValidation, NESTED_STACK_RESOURCE_TYPE } from './validate.js';

export function renderRecreateTargetsErrors(validation: RecreateTargetsValidation): string | null {
  const lines: string[] = [];

  const FLAG_UMBRELLA = '--recreate-via-cc-api / --recreate-via-sdk-provider';

  if (validation.unknownLogicalIds.length > 0) {
    lines.push(
      `${FLAG_UMBRELLA} named ${validation.unknownLogicalIds.length} ` +
        `logical id(s) not present in the synth template:`
    );
    for (const id of validation.unknownLogicalIds) {
      lines.push(`  - ${id}`);
    }
    lines.push(
      `  Fix: confirm each id exists in the template (CDK display path is the ` +
        `parent; the logical id is the CFn-emitted name, e.g. ` +
        `cdkd synth | jq '.Resources | keys'). Recreate operates on the ` +
        `synth template's logical ids, not CDK display paths.`
    );
    // Do not describe here what the run does next: multi-stack orchestration makes such claims
    // wrong.
    lines.push(
      `  Note: each stack of this deploy validates this WHOLE flag list ` +
        `against its OWN template, so an id declared by a different stack of ` +
        `the same run is reported here as unknown. Name it in a deploy of ` +
        `only that stack.`
    );
    if (validation.nestedStackLogicalIds.length > 0) {
      lines.push(
        `  Note: resources inside a nested stack are NOT addressable — the ` +
          `flags name logical ids of the stack being deployed, and this ` +
          `template's nested stack(s) (` +
          `${validation.nestedStackLogicalIds.join(', ')}) carry their own. ` +
          `A logical id that a nested child happens to share with a top-level ` +
          `resource recreates the TOP-LEVEL one only, and the nested stack ` +
          `row itself is refused as a target.`
      );
    }
  }

  if (validation.missingFromState.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(
      `${FLAG_UMBRELLA} named ${validation.missingFromState.length} ` +
        `logical id(s) the template declares but cdkd state has no record of:`
    );
    for (const id of validation.missingFromState) {
      lines.push(`  - ${id}`);
    }
    lines.push(
      `  These are fresh CREATEs on the next deploy — recreate has nothing ` +
        `to destroy first. Remove the flag for these resources; the auto-route ` +
        `via Cloud Control handles fresh deploys for SDK-unwired properties, ` +
        `and SDK Provider is the default for everything else.`
    );
  }

  if (validation.ambiguousIntent.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(
      `Ambiguous intent — ${validation.ambiguousIntent.length} resource(s) ` +
        `are named in BOTH --recreate-via-cc-api and ` +
        `--prefer-sdk-route with the same Type:Prop on a ` +
        `SDK-unwired property the template uses:`
    );
    for (const overlap of validation.ambiguousIntent) {
      lines.push(
        `  - ${overlap.logicalId} (${overlap.resourceType}) — both ` +
          `--recreate-via-cc-api ${overlap.logicalId} (would migrate to CC, ` +
          `honoring ${overlap.property}) AND ` +
          `--prefer-sdk-route ${overlap.resourceType}:${overlap.property} ` +
          `(would keep on SDK, leaving it unwritten)`
      );
    }
    lines.push(`  Fix: pick ONE strategy per resource.`);
  }

  if (validation.blockedStatefulTargets.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(
      `${FLAG_UMBRELLA} would destroy + recreate ` +
        `${validation.blockedStatefulTargets.length} stateful resource(s). ` +
        (validation.blockedStatefulTargets.some((t) => t.statefulReason === 'unreviewed')
          ? `Recreate can lose data — no automatic data migration. Re-run with `
          : `Recreate loses ALL data — no automatic data migration. Re-run with `) +
        `--force-stateful-recreation to acknowledge the data-loss footgun.` +
        (validation.blockedStatefulTargets.some((t) => t.protectionEvidence !== undefined)
          ? ` A resource carrying deletion protection needs more than that flag: see ` +
            `the note under it.`
          : '')
    );
    for (const blocked of validation.blockedStatefulTargets) {
      lines.push(
        `  - ${blocked.logicalId} (${recordedTypeShown(blocked.resourceType)}) — ` +
          `${renderStatefulReason(blocked.statefulReason)}`
      );
      if (blocked.protectionEvidence !== undefined) {
        lines.push(
          `    ${recordedProtectionNote(blocked.protectionEvidence, '--force-stateful-recreation')}`
        );
      }
    }
  }

  if (validation.blockedNestedStackTargets.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(
      `${FLAG_UMBRELLA} refuses to operate on ` +
        `${validation.blockedNestedStackTargets.length} nested-stack resource(s):`
    );
    for (const blocked of validation.blockedNestedStackTargets) {
      const templateType = validation.nestedStackLogicalIds.includes(blocked.logicalId)
        ? NESTED_STACK_RESOURCE_TYPE
        : undefined;
      const shown =
        templateType && templateType !== blocked.resourceType
          ? `${recordedTypeShown(blocked.resourceType)} in state, ${templateType} in the template`
          : recordedTypeShown(blocked.resourceType);
      lines.push(`  - ${blocked.logicalId} (${shown})`);
    }
    lines.push(
      `  Recreating one would DELETE the whole child stack — every resource it ` +
        `owns, with no per-resource confirmation — and re-create it through a ` +
        `layer that does not implement cdkd's nested-stack handling. Where ` +
        `cdkd holds no state for that child, the delete is a no-op instead and ` +
        `the old resource is silently left behind. There is ` +
        `no --force-stateful-recreation bypass. A resource inside a child is ` +
        `not addressable by these flags at all.`
    );
  }

  if (validation.blockedMultiRegionTargets.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(
      `--recreate-via-cc-api / --recreate-via-sdk-provider refuses to operate on ` +
        `${validation.blockedMultiRegionTargets.length} multi-region resource(s) — ` +
        `out of scope for v1 of these flags (the destroy + recreate cycle across ` +
        `replica regions is more involved than the single-region path):`
    );
    for (const blocked of validation.blockedMultiRegionTargets) {
      lines.push(`  - ${blocked.logicalId} (${blocked.resourceType})`);
    }
    lines.push(
      `  No --force-stateful-recreation bypass — this category is structurally ` +
        `unsupported in v1. File an issue if you need this path.`
    );
  }

  if (validation.conflictingDirections.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(
      `Conflicting recreate direction — ${validation.conflictingDirections.length} ` +
        `logical id(s) named in BOTH --recreate-via-cc-api AND ` +
        `--recreate-via-sdk-provider:`
    );
    for (const id of validation.conflictingDirections) {
      lines.push(`  - ${id}`);
    }
    lines.push(
      `  Fix: pick ONE direction per resource. The two flags drive opposite ` +
        `provisionedBy targets ('cc-api' vs 'sdk').`
    );
  }

  if (validation.blockedAlreadySdk.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(
      `--recreate-via-sdk-provider named ${validation.blockedAlreadySdk.length} ` +
        `resource(s) that are NOT currently sticky on Cloud Control API (the ` +
        `reverse migration is a no-op):`
    );
    for (const blocked of validation.blockedAlreadySdk) {
      lines.push(`  - ${blocked.logicalId} (${recordedTypeShown(blocked.resourceType)})`);
    }
    lines.push(
      `  Fix: drop these logical ids from --recreate-via-sdk-provider. ` +
        `They are already SDK-managed (or pre-v7 legacy state, treated as SDK).`
    );
  }

  if (validation.blockedAlreadyCcApi.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(
      `--recreate-via-cc-api named ${validation.blockedAlreadyCcApi.length} ` +
        `resource(s) that are ALREADY sticky on Cloud Control API, or whose ` +
        `type has no SDK provider (the migration is a no-op):`
    );
    for (const blocked of validation.blockedAlreadyCcApi) {
      lines.push(`  - ${blocked.logicalId} (${recordedTypeShown(blocked.resourceType)})`);
    }
    lines.push(
      `  Fix: drop these logical ids from --recreate-via-cc-api. ` +
        `They are already CC-managed; a destroy + recreate cycle would ` +
        `produce the same end state at the cost of unnecessary downtime.`
    );
  }

  if (validation.blockedNoCcRoute.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(
      `--recreate-via-cc-api named ${validation.blockedNoCcRoute.length} ` +
        `resource(s) of types Cloud Control API cannot create:`
    );
    for (const blocked of validation.blockedNoCcRoute) {
      lines.push(`  - ${blocked.logicalId} (${blocked.templateType}) — ${blocked.reason}`);
    }
    lines.push(
      `  The recreate deletes the existing resource first and then creates it ` +
        `through Cloud Control, which would fail and leave the resource deleted. ` +
        `None of these resources was touched. Fix: drop these logical ids from ` +
        `--recreate-via-cc-api; they stay on their current route. There is no bypass flag.`
    );
  }

  if (validation.blockedCcBroken.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(
      `--recreate-via-cc-api named ${validation.blockedCcBroken.length} ` +
        `resource(s) of types cdkd never runs on Cloud Control (${CC_BROKEN_REASON}):`
    );
    for (const blocked of validation.blockedCcBroken) {
      lines.push(`  - ${blocked.logicalId} (${blocked.templateType})`);
    }
    lines.push(
      `  cdkd keeps these types on their SDK provider whatever the flag says, so the ` +
        `recreate would delete each resource and create it again on the same SDK route. ` +
        `None of these resources was touched. Fix: drop these logical ids from ` +
        `--recreate-via-cc-api.`
    );
  }

  if (validation.blockedNoSdkProvider.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(
      `--recreate-via-sdk-provider named ${validation.blockedNoSdkProvider.length} ` +
        `resource(s) of types cdkd has no SDK provider for (Tier 2 CC-only):`
    );
    for (const blocked of validation.blockedNoSdkProvider) {
      lines.push(`  - ${blocked.logicalId} (${recordedTypeShown(blocked.resourceType)})`);
    }
    lines.push(
      `  Fix: drop these logical ids from --recreate-via-sdk-provider. ` +
        `The destroy + recreate would route via Cloud Control anyway — there's ` +
        `no SDK alternative available.`
    );
  }

  if (validation.ambiguousIntentSdk.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(
      `Inverse ambiguous intent — ${validation.ambiguousIntentSdk.length} ` +
        `--recreate-via-sdk-provider target(s) would IMMEDIATELY be re-routed ` +
        `back to Cloud Control after the recreate because their template uses ` +
        `SDK-unwired properties NOT in --prefer-sdk-route:`
    );
    for (const overlap of validation.ambiguousIntentSdk) {
      lines.push(
        `  - ${overlap.logicalId} (${recordedTypeShown(overlap.resourceType)}) — template uses ` +
          `${overlap.property}; the default-on CC auto-route would re-route ` +
          `the recreated resource back to CC immediately`
      );
    }
    lines.push(
      `  Fix: pass each SDK-unwired property to --prefer-sdk-route as TYPE:PROPERTY ` +
        `so the recreated resource stays on SDK with the ` +
        `property explicitly left unwritten. Or drop --recreate-via-sdk-provider — ` +
        `the resource already routes via CC and honors the property.`
    );
  }

  return lines.length > 0 ? lines.join('\n') : null;
}

/**
 * The recorded type is state-writer text: never print it raw, so it cannot forge rows or pasteable
 * commands.
 */
function recordedTypeShown(resourceType: string): string {
  return plainIdentOr(resourceType, 'a resource type that is not a plain identifier');
}

/** Trim too: canonicalizeRegion only lower-cases. */
export function foldRegion(region: string | undefined): string | undefined {
  return canonicalizeRegion(region?.trim());
}
