import { taskLabels } from './detached-record.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  awaitLoopbackForwarderStatus,
  buildNamespaceOwnerForwarderDockerArgs,
  describeForwarderFailure,
  loopbackForwarderPlan,
  type LoopbackForwarderNamespace,
  type LoopbackForwarderResult,
  type WorkloadAwsWiring,
} from 'cdk-local/internal';
import { describeDockerFailure, getDockerCmd } from '../../utils/docker-cmd.js';
import { CdkdError } from '../../utils/error-handler.js';
import { getLogger } from '../../utils/logger.js';
import { DockerRunnerError, removeContainer } from '../docker-runner.js';
import { prepareLocalLoopbackForwarder } from '../local-aws-wiring.js';
import { interruptedError, namedSubject, runDockerStep } from './cleanup.js';
import type { EcsRunState } from './types.js';

const execFileAsync = promisify(execFile);

export async function startNamespaceForwarder(
  state: EcsRunState,
  forwarder: { name: string; container: string; namespace: LoopbackForwarderNamespace },
  containerName: string,
  ports: readonly number[],
  wiring: WorkloadAwsWiring
): Promise<boolean> {
  const label =
    wiring.mode === 'emulator'
      ? `--aws-emulator ${wiring.emulatorEndpoint?.url ?? ''}`
      : wiring.mixed
        ? `--aws-emulator ${wiring.mixed.emulatorEndpoint.url} (mixed mode)`
        : 'The AWS endpoint override (AWS_ENDPOINT_URL*)';
  const plan = loopbackForwarderPlan(wiring, ports);
  const fatal = wiring.mode === 'emulator' || plan.resignConfigHostPath !== undefined;
  await prepareLocalLoopbackForwarder(wiring);
  const { name } = forwarder;
  const args = buildNamespaceOwnerForwarderDockerArgs({
    name,
    namespace: forwarder.namespace,
    ports: plan.ports,
    probe: wiring.probeHealth ? 'health' : 'tcp',
    ...(wiring.caHostPath ? { caHostPath: wiring.caHostPath } : {}),
    ...(wiring.skipPull ? { skipPull: true } : {}),
    ...(plan.resignConfigHostPath ? { resignConfigHostPath: plan.resignConfigHostPath } : {}),
  });
  if (state.taskId) args.splice(1, 0, ...taskLabels(state.taskId));
  getLogger()
    .child('ecs-runner')
    .debug(`Starting loopback forwarder ${name} for ports ${ports.join(',')}`);

  try {
    await runDockerStep(
      state,
      () => runForwarderContainer(args, containerName),
      (id) => {
        state.forwarders.push({ name, id, container: forwarder.container, joined: false });
      },
      () => removeContainer(name),
      namedSubject([{ kind: 'container', name, rm: 'docker rm -f', list: 'docker ps -a' }])
    );
  } catch (err) {
    if (state.closing) throw interruptedError();
    // A failed `docker run -d` can still have created the container.
    await removeNamespaceForwarder(state, name);
    if (fatal) throw err;
    return failed(state, fatal, `start:${containerName}`, `${label}: ${(err as Error).message}`);
  }
  let result: LoopbackForwarderResult;
  try {
    result = await awaitLoopbackForwarderStatus(name);
  } catch (err) {
    if (state.closing) throw interruptedError();
    await removeNamespaceForwarder(state, name);
    return failed(state, fatal, `start:${containerName}`, `${label}: ${(err as Error).message}`);
  }
  if (state.closing) throw interruptedError();
  if (result.ok) return true;
  await removeNamespaceForwarder(state, name);
  return failed(
    state,
    fatal,
    String(result.failedPort ?? 0),
    describeForwarderFailure(result, label)
  );
}

async function runForwarderContainer(args: string[], containerName: string): Promise<string> {
  try {
    return (await execFileAsync(getDockerCmd(), args)).stdout.trim();
  } catch (err) {
    throw new DockerRunnerError(
      `docker run failed for container '${containerName}' (its loopback AWS forwarder, which holds the container's network aliases and published ports): ${describeDockerFailure(err, args)}`
    );
  }
}

export async function removeNamespaceForwarder(state: EcsRunState, name: string): Promise<void> {
  await removeContainer(name);
  state.forwarders = state.forwarders.filter((f) => f.name !== name);
}

function failed(state: EcsRunState, fatal: boolean, key: string, message: string): false {
  if (fatal) {
    throw new CdkdError(message, 'LOCAL_AWS_EMULATOR_FORWARDER_FAILED');
  }
  state.forwarderWarnings ??= new Set<string>();
  if (!state.forwarderWarnings.has(key)) {
    state.forwarderWarnings.add(key);
    getLogger().warn(message);
  }
  return false;
}
