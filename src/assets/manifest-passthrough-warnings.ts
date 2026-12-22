import { resolve } from 'path';
import type { DockerImageAssetSource } from '../types/assets.js';
import { cacheOptionToFlag } from './docker-cache-option.js';
import {
  assemblyPathEscape,
  displayAssemblyPath,
  renderAssemblyPathEscape,
} from '../utils/assembly-path.js';
import { displayIdent } from '../utils/display-safe.js';
import { redactDockerArgvValues } from '../utils/docker-cmd.js';
import { getLogger } from '../utils/logger.js';
import { verboseAwareText } from '../utils/aws-failure-text.js';

/** Warn and document; never refuse or add an opt-in flag for manifest passthrough values. */

type PassthroughField =
  | 'dockerFile'
  | 'dockerBuildContexts'
  | 'dockerBuildSecrets'
  | 'dockerBuildSsh'
  | 'cacheFrom'
  | 'cacheTo'
  | 'dockerOutputs';

interface HostPathRef {
  field: PassthroughField;
  where: string;
  path: string;
  write: boolean;
}

/**
 * Over-inclusive on purpose: a keyless part is itself a candidate. `write` means `dest=`, or a
 * keyless part under `bareIsWrite`; never infer it from the field.
 */
function candidateHostPaths(
  value: string,
  opts: { bareIsWrite: boolean }
): { path: string; write: boolean }[] {
  const out: { path: string; write: boolean }[] = [];
  for (const part of value.split(',')) {
    const eq = part.indexOf('=');
    if (eq < 0) {
      const bare = part.trim();
      if (bare.length > 0) out.push({ path: bare, write: opts.bareIsWrite });
      continue;
    }
    const key = part.slice(0, eq).trim().toLowerCase();
    const v = part.slice(eq + 1).trim();
    if (v.length === 0) continue;
    // Only `src` / `source` / `dest` keys make BuildKit touch a file; others (ref, scope, env) are
    // not paths.
    if (key !== 'src' && key !== 'source' && key !== 'dest') continue;
    out.push({ path: v, write: key === 'dest' });
  }
  return out;
}

function hostPathsOf(source: DockerImageAssetSource): HostPathRef[] {
  const refs: HostPathRef[] = [];

  if (source.dockerFile) {
    refs.push({ field: 'dockerFile', where: 'dockerFile', path: source.dockerFile, write: false });
  }
  // Judge the rendered `k=v` (buildx splits at the first `=`); not CSV, so do not split on commas.
  for (const [k, v] of Object.entries(source.dockerBuildContexts ?? {})) {
    const rendered = `${k}=${v}`;
    const contextPath = rendered.slice(rendered.indexOf('=') + 1).trim();
    if (contextPath.length === 0) continue;
    refs.push({
      field: 'dockerBuildContexts',
      where: k,
      path: contextPath,
      write: false,
    });
  }
  // buildx splits the whole `--ssh` string at the first `=`; only the right side is
  // comma-separated paths.
  const ssh = source.dockerBuildSsh ?? '';
  const sshEq = ssh.indexOf('=');
  (sshEq < 0 ? [] : ssh.slice(sshEq + 1).split(',')).forEach((entry, i) => {
    const p = entry.trim();
    if (p.length > 0) {
      refs.push({ field: 'dockerBuildSsh', where: String(i), path: p, write: false });
    }
  });
  for (const [k, v] of Object.entries(source.dockerBuildSecrets ?? {})) {
    // Judge `id=${k},${v}` as pushed: the unquoted key can inject CSV.
    for (const { path: p, write } of candidateHostPaths(`id=${k},${v}`, {
      bareIsWrite: false,
    })) {
      refs.push({ field: 'dockerBuildSecrets', where: k, path: p, write });
    }
  }
  // Judge the rendered cache flag, not `params`: `type` or a key can inject `src=` / `dest=`.
  (source.cacheFrom ?? []).forEach((c, i) => {
    for (const { path: p, write } of candidateHostPaths(cacheOptionToFlag(c), {
      bareIsWrite: false,
    })) {
      refs.push({ field: 'cacheFrom', where: String(i), path: p, write });
    }
  });
  if (source.cacheTo) {
    for (const { path: p, write } of candidateHostPaths(cacheOptionToFlag(source.cacheTo), {
      bareIsWrite: false,
    })) {
      refs.push({ field: 'cacheTo', where: 'cacheTo', path: p, write });
    }
  }
  (source.dockerOutputs ?? []).forEach((o, i) => {
    for (const { path: p, write } of candidateHostPaths(o, { bareIsWrite: true })) {
      refs.push({ field: 'dockerOutputs', where: String(i), path: p, write });
    }
  });

  return refs;
}

export function warnEscapingBuildKitPaths(
  source: DockerImageAssetSource,
  base: string,
  bound: string
): void {
  const logger = getLogger().child('assets');
  // A context that contains the outdir must not widen the bound, so the read exemption is off
  // then.
  const contextNarrows = assemblyPathEscape(base, base, resolve(bound)) !== undefined;
  for (const ref of hostPathsOf(source)) {
    // Writes get no inside-context exemption: a dest there creates files in the user's tree.
    if (!ref.write && contextNarrows && assemblyPathEscape(base, base, ref.path) === undefined) {
      continue;
    }
    const escape = assemblyPathEscape(base, bound, ref.path);
    if (escape === undefined) continue;
    const verb = ref.write ? 'WRITE to' : 'read';
    // Use `provenanceOverride`, not `action`, which renders "Refusing to ...".
    // cdkd-raw-beside-safe: `renderAssemblyPathEscape` is a safe RENDERER — it
    // renders every path through `displayAssemblyPath` and the rest is its own
    // literal text. `ref.field` and `verb` are this module's own literals; the
    // manifest-chosen key renders through `displayIdent` (go-to-k/cdkd#3617).
    logger.warn(
      `Docker asset ${ref.field}` +
        (ref.where === ref.field ? '' : `[${displayIdent(ref.where)}]`) +
        ` names a host path ` +
        `outside the assembly, which ` +
        `${renderAssemblyPathEscape(
          escape,
          bound,
          'load',
          `cdkd will ${verb} it during the image build, matching the CDK CLI — a ` +
            `pre-synthesized assembly is trusted input. If you did not produce this ` +
            `assembly, that is a host path it chose and the CloudFormation template ` +
            `does not show.`
        )}`
    );
  }
}

export function warnManifestExecutable(executable: readonly string[]): void {
  const [cmd, ...rest] = executable;
  const logger = getLogger().child('assets');
  // Log only the command at warn: the redactor misses flags like `--token`, so the full argv stays
  // at debug.
  logger.debug(`source.executable argv: ${redactDockerArgvValues([...executable]).join(' ')}`);
  logger.warn(
    `Docker asset source.executable runs a command this asset manifest chose, on ` +
      `this machine: ${displayAssemblyPath(cmd ?? '')}` +
      (rest.length > 0
        ? ` (with ${rest.length} argument(s); ` +
          verboseAwareText('--verbose shows them)', 'listed in the debug line above)')
        : '') +
      `. cdkd runs it, matching the CDK CLI — a pre-synthesized assembly is trusted ` +
      `input. Note that this means deploying from a pre-synthesized assembly DOES ` +
      `execute code from it, which the CloudFormation template does not show.`
  );
}

const warnedDestinations: Record<'bucket' | 'repository', Set<string>> = {
  bucket: new Set(),
  repository: new Set(),
};

export function resetDestinationWarnings(): void {
  warnedDestinations.bucket.clear();
  warnedDestinations.repository.clear();
}

export function warnUnrecognizedAssetDestination(opts: {
  kind: 'bucket' | 'repository';
  name: string;
  recognized: boolean;
}): void {
  if (opts.recognized) return;
  const seen = warnedDestinations[opts.kind];
  if (seen.has(opts.name)) return;
  seen.add(opts.name);
  getLogger()
    .child('assets')
    .warn(
      `Asset destination ${opts.kind} ${displayIdent(opts.name)} is not a ` +
        `CDK-bootstrap or cdkd-managed name, so cdkd uploads there exactly as this ` +
        `asset manifest wrote it, with your credentials. That is what a custom ` +
        `bootstrap looks like and is expected for one; if you did not configure ` +
        `it, the manifest chose where your assets go.`
    );
}
