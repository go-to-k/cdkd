import type { ContainerLogStream } from '../docker-runner.js';
import type { TaskNetwork } from '../ecs-network.js';
import type { HostPortOverrides } from './host-ports.js';

export class EcsTaskRunnerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EcsTaskRunnerError';
    Object.setPrototypeOf(this, EcsTaskRunnerError.prototype);
  }
}

export interface RunEcsTaskOptions {
  cluster: string;
  stateSourceGiven?: boolean;
  mixedModeRealCredentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
  mixedModeRealTaskCredentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
  emulatorTaskCredentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
  envOverrides?: Record<string, Record<string, string | null> | undefined>;
  containerHost: string;
  skipHostPortPublish?: boolean;
  hostPortOverrides?: HostPortOverrides;
  taskCredentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
  taskRoleArn?: string;
  platformOverride?: string;
  skipPull: boolean;
  ecrRoleArn?: string;
  keepRunning: boolean;
  detach: boolean;
  region?: string;
  stackRegion?: string;
  profile?: string;
  stateRecordRegion?: string;
  imagePlanByContainer?: Map<string, string>;
  imageOverrideByContainer?: ReadonlyMap<string, string>;
  /**
   * Second-from-last subnet octet (1..254, default 170); ignored with taskRoleArn, whose
   * credentials are served only from 169.254.170.2.
   */
  subnetOctet?: number;
  /** Flat `['--add-host', 'name:ip', ...]` pairs, appended to `docker run` verbatim. */
  addHostFlags?: ReadonlyArray<string>;
  hostGatewayExtraHosts?: ReadonlyArray<{ host: string; ip: string }>;
  existingNetwork?: TaskNetwork;
  networkAliasesByContainer?: ReadonlyMap<string, ReadonlyArray<string>>;
  profileCredentialsFile?: { hostPath: string; containerPath: string; profileName: string };
}

export interface EcsRunState {
  taskId?: string;
  network: TaskNetwork | undefined;
  dockerVolumeNames: string[];
  startedContainers: { name: string; id: string }[];
  /**
   * An unjoined forwarder is removed even under --keep-running: it holds the container's published
   * ports.
   */
  forwarders: {
    name: string;
    id: string;
    container: string;
    joined: boolean;
  }[];
  forwarderWarnings?: Set<string>;
  logStreams: { containerId: string; stream: ContainerLogStream }[];
  closing?: boolean;
  inFlight?: InFlightDockerStep | undefined;
}

/**
 * `settled` never rejects and must settle only after what the step created is recorded in the
 * state.
 */
export interface InFlightDockerStep {
  settled: Promise<void>;
  abandon: () => Promise<void>;
  subject: { what: string; remedy: string };
  /** Once set, a step that completes later must remove what it created instead of recording it. */
  abandoned?: boolean;
}

export const IN_FLIGHT_STEP_TIMEOUT_MS = 20_000;

export interface RunEcsTaskResult {
  exitCode: number;
  essentialContainerName?: string;
  state: EcsRunState;
}

export function createEcsRunState(): EcsRunState {
  return {
    network: undefined,
    dockerVolumeNames: [],
    startedContainers: [],
    forwarders: [],
    logStreams: [],
    closing: false,
    inFlight: undefined,
  };
}

export class EcsTaskInterruptedError extends EcsTaskRunnerError {
  constructor() {
    super('Interrupted; the task is being torn down.');
    this.name = 'EcsTaskInterruptedError';
    Object.setPrototypeOf(this, EcsTaskInterruptedError.prototype);
  }
}
