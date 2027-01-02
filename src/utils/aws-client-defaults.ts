/**
 * The SDK ignores proxy env vars and SSO needs the handler in clientConfig. Spread first; site
 * keys win.
 */

import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Agent as HttpsAgent } from 'node:https';
import { rootCertificates } from 'node:tls';
// Keep `.ts` import spellings: everything reachable from aws-clients.ts must resolve under node's
// literal type stripping.
import { ProxyRoutingAgent } from './proxy-routing-agent.ts';
import { SharedConnectionAgent } from './shared-connection-agent.ts';
import { currentStackAwsScope } from './stack-aws-scope.ts';
import { sdkCallLogConfig } from './sdk-call-log.ts';
import { notingAcceptedCalls, type CallLogger } from './accepted-writes.ts';

export interface AwsClientDefaultsOptions {
  profile?: string | undefined;
  /**
   * Returns the caller's own identity despite --role-arn, for local workloads and --assume-role
   * hops.
   */
  ignoreAssumedRole?: boolean | undefined;
  realAws?: boolean | undefined;
}

export interface AssumedRoleCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration?: Date;
}

export type AssumedRoleProvider = () => Promise<AssumedRoleCredentials>;

export interface AwsClientDefaults {
  region?: string;
  requestHandler?: NodeHttpHandler;
  endpoint?: string;
  credentials?:
    | ReturnType<typeof defaultProvider>
    | AssumedRoleProvider
    | AssumedRoleCredentials
    | CallerEnvCredentials;
  logger?: CallLogger;
}

/** Naming the default profile makes the SDK chain skip its env link (which holds the assumed role). */
const SDK_DEFAULT_PROFILE = 'default';

const MULTIPLE_CREDENTIAL_SOURCES_WARNING = 'Multiple credential sources detected';

/**
 * Drops only the multiple-sources warning, false here. Object must be a plain literal (not
 * NoOpLogger) or it is bypassed.
 */
export const CHAIN_LOGGER = {
  trace: (..._args: unknown[]): void => {},
  debug: (..._args: unknown[]): void => {},
  info: (..._args: unknown[]): void => {},
  warn: (...args: unknown[]): void => {
    if (
      args.some(
        (arg) => typeof arg === 'string' && arg.includes(MULTIPLE_CREDENTIAL_SOURCES_WARNING)
      )
    ) {
      return;
    }
    console.warn(...args);
  },
  error: (...args: unknown[]): void => {
    console.error(...args);
  },
};

const drop = (..._args: unknown[]): void => {};

/** Of the few lines the SDK prints itself when it has no logger, cdkd keeps the credential one. */
const DEFAULT_CLIENT_LOGGER: CallLogger = notingAcceptedCalls({
  trace: drop,
  debug: drop,
  info: drop,
  warn: (...args) => {
    if (args.some((a) => typeof a === 'string' && a.includes(MULTIPLE_CREDENTIAL_SOURCES_WARNING)))
      console.warn(...args);
  },
  error: drop,
});

export const PROXY_ENV_VARS = [
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'ALL_PROXY',
  'all_proxy',
] as const;

/**
 * SDK has no connect timeout by default. Pass a handler instance, not options (HTTP/2 clients
 * ignore them); no requestTimeout.
 */
export const SDK_CONNECTION_TIMEOUT_MS = 10_000;

/**
 * Uncapped sockets: the connect timer starts at request issue, so a request queued for a socket
 * would time out.
 */
function plainRequestHandler(): NodeHttpHandler {
  const handler = new NodeHttpHandler({
    connectionTimeout: SDK_CONNECTION_TIMEOUT_MS,
    httpAgent: { maxSockets: Infinity },
    httpsAgent: new SharedConnectionAgent(),
  });
  // An agent instance makes smithy send an `Expect: 100-continue` body without waiting for S3's
  // answer; keep the wait.
  (handler as unknown as { externalAgent: boolean }).externalAgent = false;
  return handler;
}

let proxyConfigured: boolean | undefined;

let assumedRoleCredentials: AssumedRoleCredentials | undefined;

let assumedRoleProvider: AssumedRoleProvider | undefined;

let preAssumeEnvCredentials: CallerEnvCredentials | undefined;

export interface AwsEndpointOverrideDefaults {
  endpoint: string;
  caPem?: string;
  credentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
}

let endpointOverrideSource: (() => AwsEndpointOverrideDefaults | undefined) | undefined;

export function setAwsEndpointOverrideSource(
  source: (() => AwsEndpointOverrideDefaults | undefined) | undefined
): void {
  endpointOverrideSource = source;
}

/** Scoped, not swapped: real-AWS and emulator reads may be in flight at once. */
const realAwsScope = new AsyncLocalStorage<true>();

export function runWithRealAws<T>(fn: () => T): T {
  return realAwsScope.run(true, fn);
}

function activeEndpointOverride(realAws?: boolean): AwsEndpointOverrideDefaults | undefined {
  if (realAws === true || realAwsScope.getStore() === true) return undefined;
  return endpointOverrideSource?.();
}

export function awsEndpointOverrideActive(): boolean {
  return activeEndpointOverride() !== undefined;
}

export function awsEndpointOverrideUrl(): string | undefined {
  return activeEndpointOverride()?.endpoint;
}

/**
 * Outranks the proxy, --role-arn and the caller opt-out so the endpoint's own keys sign requests;
 * if it has none, the client's own chain answers.
 */
function endpointOverrideDefaults(o: AwsEndpointOverrideDefaults): AwsClientDefaults {
  const httpsAgent = new HttpsAgent({
    keepAlive: true,
    ...(o.caPem !== undefined && { ca: [...rootCertificates, o.caPem] }),
  });
  const creds = o.credentials;
  return {
    endpoint: o.endpoint,
    requestHandler: new NodeHttpHandler({
      httpsAgent,
      connectionTimeout: SDK_CONNECTION_TIMEOUT_MS,
    }),
    ...(creds && {
      credentials: {
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
        ...(creds.sessionToken !== undefined && { sessionToken: creds.sessionToken }),
      },
    }),
  };
}

export interface CallerEnvCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export const SECOND_ROLE_PUBLISH_REFUSAL =
  'An assumed role has already been published for this process. ' +
  '`--role-arn` is a single process-wide decision taken once at a command entry; ' +
  'publishing a second role would leave clients built before and after it running as ' +
  'different identities.';

/**
 * Refuses a second publish (clients would run as different identities). Copy so callers cannot
 * mutate it.
 */
export function setAssumedRoleCredentials(
  credentials: AssumedRoleCredentials,
  refresh?: AssumedRoleProvider
): void {
  if (assumedRoleCredentials !== undefined) {
    throw new Error(SECOND_ROLE_PUBLISH_REFUSAL);
  }
  assumedRoleCredentials = copyOfRole(credentials);
  assumedRoleProvider = refresh === undefined ? undefined : refreshingProvider(refresh);
}

function copyOfRole(credentials: AssumedRoleCredentials): AssumedRoleCredentials {
  return {
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    sessionToken: credentials.sessionToken,
    ...(credentials.expiration && { expiration: credentials.expiration }),
  };
}

/** Not below the SDK's own 5-minute window, or its clients ask again on every request. */
const ROLE_REFRESH_LEAD_MS = 6 * 60_000;
const ROLE_REFRESH_RETRY_MS = 30_000;

/** A failed refresh answers the current session, which AWS still takes until it expires. */
function refreshingProvider(refresh: AssumedRoleProvider): AssumedRoleProvider {
  let inFlight: Promise<void> | undefined;
  let retryAt = 0;
  const provider: AssumedRoleProvider = async () => {
    const current = assumedRoleCredentials;
    const due =
      current?.expiration !== undefined &&
      current.expiration.getTime() - Date.now() <= ROLE_REFRESH_LEAD_MS;
    if (due && (inFlight !== undefined || Date.now() >= retryAt)) {
      inFlight ??= refresh()
        .then(
          (next) => {
            // A reset, or another role published since, owns the slot now.
            if (assumedRoleProvider === provider) assumedRoleCredentials = copyOfRole(next);
          },
          () => {
            retryAt = Date.now() + ROLE_REFRESH_RETRY_MS;
          }
        )
        .finally(() => {
          inFlight = undefined;
        });
      await inFlight;
    }
    if (assumedRoleCredentials === undefined) {
      throw new Error('The assumed role is no longer published for this process.');
    }
    return copyOfRole(assumedRoleCredentials);
  };
  return provider;
}

/** Call before overwriting the AWS_* env vars. Copy so callers cannot mutate it. */
export function setPreAssumeEnvCredentials(credentials: CallerEnvCredentials | undefined): void {
  preAssumeEnvCredentials = credentials
    ? {
        accessKeyId: credentials.accessKeyId,
        secretAccessKey: credentials.secretAccessKey,
        ...(credentials.sessionToken !== undefined && { sessionToken: credentials.sessionToken }),
      }
    : undefined;
}

export function getPreAssumeEnvCredentials(): CallerEnvCredentials | undefined {
  return preAssumeEnvCredentials;
}

export function getAssumedRoleCredentials(): AssumedRoleCredentials | undefined {
  return assumedRoleCredentials;
}

function isProxyConfigured(): boolean {
  if (proxyConfigured === undefined) {
    // Check every variable (no short-circuit) so a later whitespace-only one is still rejected.
    let configured = false;
    for (const name of PROXY_ENV_VARS) {
      const value = process.env[name];
      if (value === undefined || value === '') continue;
      if (value.trim() === '') {
        throw new Error(
          `${name} is set to whitespace only. Set it to a proxy URL ` +
            `(e.g. http://proxy.example:8080) or unset it.`
        );
      }
      configured = true;
    }
    proxyConfigured = configured;
  }
  return proxyConfigured;
}

/**
 * Never clear process.env here: clients are built concurrently. A site's `profile` must be passed
 * to this helper too.
 */
function callerIdentityForOptOut(
  options: AwsClientDefaultsOptions,
  requestHandler: NodeHttpHandler | undefined
): AwsClientDefaults['credentials'] | undefined {
  const profile =
    options.profile !== undefined && options.profile !== ''
      ? options.profile
      : process.env['AWS_PROFILE'];
  if (profile !== undefined && profile !== '') return undefined;

  const caller = preAssumeEnvCredentials;
  if (caller) {
    return {
      accessKeyId: caller.accessKeyId,
      secretAccessKey: caller.secretAccessKey,
      ...(caller.sessionToken && { sessionToken: caller.sessionToken }),
    };
  }

  return defaultProvider({
    profile: SDK_DEFAULT_PROFILE,
    logger: CHAIN_LOGGER,
    ...(requestHandler && { clientConfig: { requestHandler } }),
  });
}

export function awsClientDefaults(options: AwsClientDefaultsOptions = {}): AwsClientDefaults {
  const scopeRegion = currentStackAwsScope()?.region;
  const override = activeEndpointOverride(options.realAws);
  const defaults =
    override !== undefined
      ? endpointOverrideDefaults(override)
      : credentialAndHandlerDefaults(options);
  const callLog = sdkCallLogConfig();
  const logger =
    callLog === undefined ? DEFAULT_CLIENT_LOGGER : notingAcceptedCalls(callLog.logger);
  const withLog = { ...defaults, logger };
  return scopeRegion === undefined ? withLog : { region: scopeRegion, ...withLog };
}

function credentialAndHandlerDefaults(options: AwsClientDefaultsOptions): AwsClientDefaults {
  // Read the proxy env first in both branches so its whitespace-only refusal is never skipped.
  const proxied = isProxyConfigured();
  const optedOut = options.ignoreAssumedRole === true;
  const assumed = optedOut ? undefined : (assumedRoleProvider ?? assumedRoleCredentials);
  const optedOutOfPublishedRole = optedOut && assumedRoleCredentials !== undefined;

  if (!proxied) {
    const plainHandler = plainRequestHandler();
    if (assumed) return { requestHandler: plainHandler, credentials: assumed };
    const caller = optedOutOfPublishedRole
      ? callerIdentityForOptOut(options, undefined)
      : undefined;
    return caller
      ? { requestHandler: plainHandler, credentials: caller }
      : { requestHandler: plainHandler };
  }

  // Fresh agent per call: destroying one client's handler aborts a shared agent's in-flight
  // sockets.
  const agent = new ProxyRoutingAgent();
  const requestHandler = new NodeHttpHandler({
    httpAgent: agent,
    httpsAgent: agent,
    connectionTimeout: SDK_CONNECTION_TIMEOUT_MS,
  });

  if (assumed) {
    return { requestHandler, credentials: assumed };
  }

  const caller = optedOutOfPublishedRole
    ? callerIdentityForOptOut(options, requestHandler)
    : undefined;
  if (caller) return { requestHandler, credentials: caller };

  return {
    requestHandler,
    credentials: defaultProvider({
      ...(options.profile !== undefined && options.profile !== '' && { profile: options.profile }),
      clientConfig: { requestHandler },
    }),
  };
}

export function resetAwsClientDefaults(): void {
  proxyConfigured = undefined;
  assumedRoleCredentials = undefined;
  assumedRoleProvider = undefined;
  preAssumeEnvCredentials = undefined;
}
