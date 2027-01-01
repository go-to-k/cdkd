import { cdkdRemedy } from '../utils/pasteable-command.js';
import { attachLocalLoopbackForwarder } from './local-aws-wiring.js';
import { basename, dirname } from 'node:path';
import { promisify } from 'node:util';
import { execFile as execFileCb } from 'node:child_process';
import { getLogger } from '../utils/logger.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { resolveDockerContextDirectory } from '../assets/docker-build.js';
import { describeDockerExecFailure, getDockerCmd } from '../utils/docker-cmd.js';
import { CdkdError } from '../utils/error-handler.js';
import { safeMsg } from '../utils/display-safe.js';
import {
  AssetManifestLoader,
  getDockerImageBySourceHash,
} from '../assets/asset-manifest-loader.js';
import {
  classifySourceChange,
  createFileWatcher,
  createWatchPredicates,
  pickAgentCoreCandidateStack,
  resolveWatchConfig,
  type FileWatcher,
  type ReloadAssetContext,
  type ReloadVerdict,
  type ResolvedAgentCoreRuntime,
} from 'cdk-local/internal';
import type { Synthesizer, SynthesisOptions } from '../synthesis/synthesizer.js';
import type { StackInfo } from '../synthesis/assembly-reader.js';
import { invokeAgentCoreWs } from './agentcore-ws-client.js';
import { waitForAgentCorePing } from './agentcore-client.js';

export const WATCH_INTERRUPTED_CODE = 'LOCAL_INVOKE_AGENTCORE_WATCH_INTERRUPTED';

const execFileAsync = promisify(execFileCb);

export interface AgentCoreWatchInvokeOutcome {
  pendingReload: boolean;
}

export interface RunAgentCoreWatchLoopArgs {
  containerHost: string;
  hostPort: number;
  options: { output: string };
  resolvedTarget: string;
  resolved: ResolvedAgentCoreRuntime;
  synthesizer: Pick<Synthesizer, 'synthesize'>;
  synthOpts: SynthesisOptions;
  stacks: StackInfo[];
  invokeOnce: (args: {
    hostPort: number;
    abortSignal: AbortSignal;
    firstIteration: boolean;
  }) => Promise<AgentCoreWatchInvokeOutcome>;
  rebuild: () => Promise<{ containerId: string; hostPort: number; stacks: StackInfo[] }>;
  softReload: (newAssetSourceDir: string) => Promise<{ stacks: StackInfo[] }>;
  __watcherFactory?: (onChange: (changedPaths: readonly string[]) => void) => FileWatcher;
  __waitForPing?: (host: string, port: number) => Promise<void>;
  __classifierContext?: (
    changedPaths: readonly string[]
  ) => Promise<ReloadAssetContext | undefined>;
}

export async function runAgentCoreWatchLoop(args: RunAgentCoreWatchLoopArgs): Promise<void> {
  const logger = getLogger();
  const waitForPing = args.__waitForPing ?? waitForAgentCorePing;

  let currentHostPort = args.hostPort;
  let currentStacks = args.stacks;

  let reloadChain: Promise<unknown> = Promise.resolve();
  let currentAbort: AbortController | undefined;
  let pendingReload = false;
  // A failed reload can leave `currentHostPort` on a torn-down container; check this before
  // waitForPing.
  let reloadFailed = false;

  const watcherFactory =
    args.__watcherFactory ??
    ((onChange) => {
      const watchRoot = process.cwd();
      const { ignored, shouldTrigger, excludePatterns } = createWatchPredicates({
        watchRoot,
        output: args.options.output,
        watchConfig: resolveWatchConfig(),
      });
      logger.info(
        `Watching ${watchRoot} for source changes (excluding ${excludePatterns.join(', ')}).`
      );
      return createFileWatcher({ paths: [watchRoot], ignored, shouldTrigger, onChange });
    });

  const cdkOutDir = args.options.output;
  const assetLoader = new AssetManifestLoader();

  const watcher = watcherFactory((changedPaths) => {
    const next = reloadChain.then(async () => {
      let verdict: ReloadVerdict = { kind: 'rebuild', reason: 'classifier not consulted' };
      try {
        let assetCtx: ReloadAssetContext | undefined;
        if (args.__classifierContext) {
          assetCtx = await args.__classifierContext(changedPaths);
        } else {
          const { stacks: freshStacks } = await args.synthesizer.synthesize(args.synthOpts);
          const oldAssetHash = await deriveOldAssetHash({
            resolvedTarget: args.resolvedTarget,
            resolved: args.resolved,
            stacks: currentStacks,
            cdkOutDir,
            assetLoader,
          });
          assetCtx = await loadAgentCoreAssetContext({
            resolvedTarget: args.resolvedTarget,
            resolved: args.resolved,
            stacks: freshStacks,
            cdkOutDir,
            assetLoader,
            ...(oldAssetHash !== undefined && { oldAssetHash }),
          });
        }
        verdict = classifySourceChange(changedPaths, assetCtx);
        logger.info(
          `Detected source change (${changedPaths.length} path(s)); verdict=${verdict.kind} (${verdict.reason}).`
        );
      } catch (err) {
        logger.warn(
          `Reload: classifier context unavailable ` +
            `(${describeAwsFailure(err).detail}); falling back to rebuild.`
        );
        verdict = {
          kind: 'rebuild',
          reason: 'classifier context unavailable; falling back to rebuild',
        };
      }
      // Set before aborting: the invoke promise resolves on abort and the loop must then re-enter.
      pendingReload = true;
      logger.warn(
        'cdkd local invoke-agentcore --watch: source change detected; closing the active ' +
          'invocation so the client can reconnect to the rebuilt container.'
      );
      currentAbort?.abort();
      try {
        if (verdict.kind === 'soft-reload') {
          const { stacks: newStacks } = await args.softReload(verdict.newAssetSourceDir);
          currentStacks = newStacks;
          logger.info(
            `Reload: soft-reloaded the agent container (docker cp + docker restart; ` +
              `container ID + host port preserved).`
          );
        } else {
          const { hostPort: newHostPort, stacks: newStacks } = await args.rebuild();
          currentHostPort = newHostPort;
          currentStacks = newStacks;
          logger.info(`Reload: rebuilt the agent container.`);
        }
      } catch (err) {
        if (err instanceof CdkdError && err.code === WATCH_INTERRUPTED_CODE) {
          logger.debug(safeMsg`Reload stopped: ${err.message}`);
          reloadFailed = true;
          currentAbort?.abort();
          return;
        }
        logger.error(
          `Reload failed: ${describeAwsFailure(err).detail}. ` +
            'The previous container may already be torn down; exiting --watch loop. ' +
            `Re-run ${cdkdRemedy('cdkd local invoke-agentcore', '--watch')} to recover.`
        );
        reloadFailed = true;
        currentAbort?.abort();
      }
    });
    reloadChain = next.catch((err) => {
      logger.error(`Reload chain threw: ${describeAwsFailure(err).detail}`);
    });
  });

  try {
    let firstIteration = true;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      if (reloadFailed) break;
      await waitForPing(args.containerHost, currentHostPort);
      const abort = new AbortController();
      currentAbort = abort;
      pendingReload = false;
      try {
        const outcome = await args.invokeOnce({
          hostPort: currentHostPort,
          abortSignal: abort.signal,
          firstIteration,
        });
        firstIteration = false;
        if (outcome.pendingReload) pendingReload = true;
      } finally {
        currentAbort = undefined;
      }
      if (!pendingReload) {
        await reloadChain.catch(() => undefined);
        if (!pendingReload) break;
      }
      await reloadChain.catch(() => undefined);
    }
  } finally {
    try {
      await watcher.close();
    } catch (err) {
      logger.warn(`Watcher close failed: ${describeAwsFailure(err).detail}`);
    }
  }
}

export { invokeAgentCoreWs };

/**
 * Soft-reload the agent container in place: `docker cp` the freshly-synthed
 * asset directory contents into the running container's WORKDIR + `docker
 * restart`.
 *
 * - WORKDIR is resolved from the live container's image config via
 *   `docker inspect --format '{{.Config.WorkingDir}}'`. An empty WORKDIR
 *   (Docker runtime default) maps to `/`. For CodeConfiguration runtimes the
 *   generated Dockerfile sets `WORKDIR /app`, so the copy lands there.
 * - The trailing `/.` on the source ensures CONTENTS are copied (not the
 *   directory itself); the trailing `/` on the dest forces docker cp to treat
 *   it as a directory.
 * - `docker restart` cycles PID 1 — the new source is picked up by the
 *   interpreted-language runtime on its next startup. The container ID + host
 *   port + network are preserved across the restart.
 *
 * @internal — exported for unit tests of the docker-cp + docker-restart shape
 * without standing up a real container.
 */
export async function softReloadAgentContainer(
  containerId: string,
  newAssetSourceDir: string
): Promise<void> {
  const logger = getLogger();
  const dockerCmd = getDockerCmd();

  let workdir: string;
  const inspectArgs = ['inspect', '--format', '{{.Config.WorkingDir}}', containerId];
  try {
    const { stdout } = await execFileAsync(dockerCmd, inspectArgs);
    workdir = stdout.trim() || '/';
  } catch (err) {
    throw new CdkdError(
      `softReloadAgentContainer: docker inspect of container '${containerId}' failed: ` +
        `${describeDockerExecFailure(err, inspectArgs)}.`,
      'LOCAL_INVOKE_AGENTCORE_WATCH_SOFT_RELOAD_INSPECT_FAILED'
    );
  }
  const workdirDest = workdir.endsWith('/') ? workdir : `${workdir}/`;
  logger.info(
    `Soft-reload: copying ${newAssetSourceDir} to ${containerId}:${workdirDest}, then restarting.`
  );
  const cpArgs = ['cp', `${newAssetSourceDir}/.`, `${containerId}:${workdirDest}`];
  try {
    await execFileAsync(dockerCmd, cpArgs, { maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    throw new CdkdError(
      `softReloadAgentContainer: docker cp into '${containerId}:${workdir}' failed: ` +
        `${describeDockerExecFailure(err, cpArgs)}.`,
      'LOCAL_INVOKE_AGENTCORE_WATCH_SOFT_RELOAD_CP_FAILED'
    );
  }
  const restartArgs = ['restart', containerId];
  try {
    await execFileAsync(dockerCmd, restartArgs);
  } catch (err) {
    throw new CdkdError(
      `softReloadAgentContainer: docker restart of '${containerId}' failed: ` +
        `${describeDockerExecFailure(err, restartArgs)}.`,
      'LOCAL_INVOKE_AGENTCORE_WATCH_SOFT_RELOAD_RESTART_FAILED'
    );
  }
  // `docker restart` ends the loopback forwarder (shared PID namespace), so attach a fresh one.
  await attachLocalLoopbackForwarder(containerId);
}

/**
 * Build the per-firing classifier context for the agent container. Mirrors the
 * ECS service emulator's `loadAssetContextForTarget` shape: returns `undefined`
 * (and the classifier defaults to `'rebuild'`) when the runtime's image is not
 * a CDK docker-image asset, or when the asset manifest lookup misses.
 *
 * For a CodeConfiguration (`fromCodeAsset`) runtime we treat the bundle's
 * `codeAssetHash` as the asset hash + the staged source directory as
 * `newAssetSourceDir`, and synthesize a `Dockerfile` basename that never
 * matches a real file (the generated Dockerfile lives in a build tmpdir, not
 * the source tree, so chokidar can't observe an edit to it). A `fromS3` bundle
 * has no local source tree, so it returns `undefined` and the classifier
 * defaults to rebuild.
 *
 * NOTE: `loadAgentCoreAssetContext` is NOT exported from `cdk-local/internal`
 * (verified against `node_modules/cdk-local/dist/internal.d.ts`), so this
 * helper is copied locally; `deriveOldAssetHash` is copied for the same reason.
 *
 * @internal — exported for the watch loop's classifier dispatch test.
 */
export async function loadAgentCoreAssetContext(args: {
  resolvedTarget: string;
  resolved: ResolvedAgentCoreRuntime;
  stacks: StackInfo[];
  cdkOutDir: string;
  assetLoader: AssetManifestLoader;
  oldAssetHash?: string;
}): Promise<ReloadAssetContext | undefined> {
  const { resolvedTarget, resolved, stacks, cdkOutDir, assetLoader, oldAssetHash } = args;
  const newCandidate = pickAgentCoreCandidateStack(resolvedTarget, stacks);
  if (!newCandidate) return undefined;
  // Read assets from the manifest's directory but contain them in the app outdir: a cdk.Stage
  // asset sits at `../asset.<hash>`.
  const cdkdRecord = stacks.find(
    (s) => s.stackName === newCandidate.stackName && s.region === newCandidate.region
  );
  const manifestDir = cdkdRecord?.assetManifestPath
    ? dirname(cdkdRecord.assetManifestPath)
    : cdkOutDir;
  const assetOutdir = cdkdRecord?.assetOutdir ?? manifestDir;
  if (resolved.codeArtifact) {
    if (resolved.codeArtifact.s3Source) return undefined;
    const manifest = await assetLoader.loadStackManifest(
      { stackName: newCandidate.stackName, assetManifestPath: cdkdRecord?.assetManifestPath },
      manifestDir
    );
    if (!manifest) return undefined;
    const fileAssets = assetLoader.getFileAssets(manifest, cdkdRecord?.assetManifestPath);
    const asset = fileAssets.get(resolved.codeArtifact.codeAssetHash);
    if (!asset) return undefined;
    const sourceDir = assetLoader.getAssetSourcePath(manifestDir, asset, {
      assetOutdir,
      sink: "copy that directory into the running container's workspace",
    });
    return {
      ...(oldAssetHash !== undefined && { oldAssetHash }),
      newAssetHash: resolved.codeArtifact.codeAssetHash,
      newAssetSourceDir: sourceDir,
      // Sentinel matching no source file: the real Dockerfile is generated in a build tmpdir, so
      // its edits are never watched.
      dockerFile: '.cdkd-agentcore-generated-Dockerfile',
    };
  }
  if (resolved.containerUri === undefined) return undefined;
  const manifest = await assetLoader.loadStackManifest(
    { stackName: newCandidate.stackName, assetManifestPath: cdkdRecord?.assetManifestPath },
    manifestDir
  );
  if (!manifest) return undefined;
  const dockerImageEntry = getDockerImageBySourceHash(manifest, resolved.containerUri);
  if (!dockerImageEntry) return undefined;
  const newDockerImage = dockerImageEntry.asset;
  if (!newDockerImage.source.directory) return undefined;
  const newAssetSourceDir = resolveDockerContextDirectory({
    manifestDir,
    directory: newDockerImage.source.directory,
    wrapError: (message: string) => new Error(message),
    assetOutdir,
    sink: "copy that directory into the running container's workspace",
  });
  return {
    ...(oldAssetHash !== undefined && { oldAssetHash }),
    newAssetHash: dockerImageEntry.hash,
    newAssetSourceDir,
    dockerFile: basename(newDockerImage.source.dockerFile ?? 'Dockerfile'),
  };
}

/**
 * Derive the OLD (pre-reload) asset hash for the classifier's `oldAssetHash`
 * field. Code-artifact runtimes carry the hash on the boot-time
 * `resolved.codeArtifact.codeAssetHash`; container runtimes need a manifest
 * lookup against the previous-synth stacks to extract it. Returns `undefined`
 * when the OLD hash can't be derived — the classifier treats `undefined` as
 * "force rebuild", which is the conservative default.
 *
 * NOT exported from `cdk-local/internal`, so copied locally.
 *
 * @internal — exported so its manifest lookup can be fenced beside
 * {@link loadAgentCoreAssetContext}'s, which is its twin.
 */
export async function deriveOldAssetHash(args: {
  resolvedTarget: string;
  resolved: ResolvedAgentCoreRuntime;
  stacks: StackInfo[];
  cdkOutDir: string;
  assetLoader: AssetManifestLoader;
}): Promise<string | undefined> {
  const { resolvedTarget, resolved, stacks, cdkOutDir, assetLoader } = args;
  if (resolved.codeArtifact) return resolved.codeArtifact.codeAssetHash;
  if (resolved.containerUri === undefined) return undefined;
  const candidate = pickAgentCoreCandidateStack(resolvedTarget, stacks);
  if (!candidate) return undefined;
  const manifestFile = stacks.find(
    (s) => s.stackName === candidate.stackName && s.region === candidate.region
  )?.assetManifestPath;
  const manifestDir = manifestFile !== undefined ? dirname(manifestFile) : cdkOutDir;
  const manifest = await assetLoader.loadStackManifest(
    { stackName: candidate.stackName, assetManifestPath: manifestFile },
    manifestDir
  );
  if (!manifest) return undefined;
  const entry = getDockerImageBySourceHash(manifest, resolved.containerUri);
  return entry?.hash;
}
