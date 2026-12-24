import { safeMsg } from '../utils/display-safe.js';
import { getLogger } from '../utils/logger.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';

export interface ReplacementFlagOptions {
  replace?: boolean;
  forceStatefulRecreation?: boolean;
  replaceResource?: string[];
}

export function warnDeprecatedReplacementFlags(options: ReplacementFlagOptions): void {
  const used = [
    ...(options.replace ? ['--replace'] : []),
    ...(options.replaceResource?.length ? ['--replace-resource'] : []),
    ...(options.forceStatefulRecreation ? ['--force-stateful-recreation'] : []),
  ];
  if (used.length === 0) return;
  const check = proseQuoted(cdkdRemedy('cdkd diff', '--fail-on=destructive'));
  getLogger().warn(
    safeMsg`Deprecated, to be removed in v1.0.0: ${used.join(', ')}. ` +
      'Nothing changes until then. From v1.0.0, a change that cannot be made in place replaces ' +
      'the resource without a flag where the new one can be created first, and fails the deploy ' +
      'otherwise. The old resource and its data are deleted unless its policy is RETAIN. To stop ' +
      safeMsg`before a replacement, run ${check} before the deploy, or set ` +
      '"requireApproval": "destructive" in cdk.json.'
  );
}
