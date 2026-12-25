export type {
  SpawnResult,
  SpawnError,
  RunDockerOptions,
  ForegroundOptions,
} from './docker-cmd/spawn.js';
export {
  getDockerCmd,
  runDockerStreaming,
  spawnStreaming,
  runDockerForeground,
  spawnForeground,
  formatDockerLoginError,
} from './docker-cmd/spawn.js';
export {
  DOCKER_CLIENT_ENV_KEYS,
  DOCKER_CLIENT_ENV_PREFIXES,
  DOCKER_CLIENT_ENV_PREFIX_EXEMPTIONS,
  isDockerClientEnvKey,
  isMalformedEnvKey,
} from './docker-cmd/client-env-keys.js';
export {
  partitionSensitiveEnv,
  dockerSpawnEnvWithSensitive,
  ALLOW_SECRETS_ON_ARGV_ENV,
  isFinchVmClient,
  finchSecretArgvRefusal,
  resetFinchArgvWarningsForTest,
  warnFinchArgvExposure,
} from './docker-cmd/sensitive-env.js';
export { redactDockerArgvValues } from './docker-cmd/argv-redaction.js';
export {
  DockerImageReferenceError,
  IMAGE_OPERAND_RULE,
  dockerImageOperand,
  isDockerImageOperand,
} from './docker-cmd/image-operand.js';
export { redactDockerArgvInText } from './docker-cmd/argv-in-text.js';
export {
  describeDockerExecFailure,
  describeDockerFailure,
  redactedDockerCause,
  redactedCause,
  describeDockerCapturedOutput,
} from './docker-cmd/failure.js';
