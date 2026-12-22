import { getLogger } from '../../../utils/logger.js';
import { quotedOrDescribed } from '../../../utils/pasteable-command.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import {
  emulatorDefaultRegion,
  namedEnvAwsRegion,
} from '../../../utils/emulator-default-region.js';
import { CdkdError } from '../../../utils/error-handler.js';
import type { LocalStateRecord } from 'cdk-local';
import { type ResolvedAgentCoreRuntime } from '../../../local/agentcore-resolver.js';
import {
  signAgentCoreInvocation,
  type SigV4Credentials,
} from '../../../local/agentcore-sigv4-sign.js';
import { createJwksCache, verifyJwtViaDiscovery } from '../../../local/cognito-jwt.js';
import { resolveProfileCredentials } from '../local-start-api.js';
import { localAwsEmulatorCredentials } from '../../../local/local-aws-wiring.js';
import {
  callerEnvCredentials,
  envCredentialsAreAssumedRole,
} from '../../../utils/caller-credentials.js';
import {
  assumeRoleFallbackWarning,
  resolveAssumeRoleArn,
  assumeAgentCoreExecutionRole,
} from './env.js';
import type { LocalInvokeAgentCoreOptions } from './types.js';

export async function resolveInboundAuthorization(
  resolved: ResolvedAgentCoreRuntime,
  options: { bearerToken?: string; verifyAuth: boolean }
): Promise<string | undefined> {
  const logger = getLogger();
  const authorizer = resolved.jwtAuthorizer;
  const header = options.bearerToken ? `Bearer ${options.bearerToken}` : undefined;

  if (!authorizer) return header;

  if (options.verifyAuth === false) {
    logger.warn(
      `Runtime '${resolved.logicalId}' declares a customJwtAuthorizer, but --no-verify-auth was set — ` +
        `skipping inbound JWT verification (local-dev escape hatch).`
    );
    return header;
  }

  if (!header) {
    throw new CdkdError(
      `Runtime ${quotedOrDescribed(resolved.logicalId, 'logical id')} requires an inbound JWT (customJwtAuthorizer). ` +
        `Pass --bearer-token '<jwt>', or --no-verify-auth to skip verification for local dev.`,
      'LOCAL_INVOKE_AGENTCORE_AUTH_REQUIRED'
    );
  }

  const result = await verifyJwtViaDiscovery(
    {
      discoveryUrl: authorizer.discoveryUrl,
      ...(authorizer.allowedAudience && { allowedAudience: authorizer.allowedAudience }),
      ...(authorizer.allowedClients && { allowedClients: authorizer.allowedClients }),
      ...(authorizer.allowedScopes && { allowedScopes: authorizer.allowedScopes }),
      ...(authorizer.customClaims && { customClaims: authorizer.customClaims }),
    },
    header,
    createJwksCache(),
    { warnedAt: new Map<string, number>() }
  );
  if (!result.allow) {
    throw new CdkdError(
      `Inbound JWT rejected by the runtime's customJwtAuthorizer ` +
        `(signature / issuer / expiry / audience check failed against ${authorizer.discoveryUrl}).`,
      'LOCAL_INVOKE_AGENTCORE_AUTH_DENIED'
    );
  }
  logger.info(`Inbound JWT verified against ${authorizer.discoveryUrl}.`);
  return header;
}

export async function buildSigV4HeadersIfRequested(
  options: LocalInvokeAgentCoreOptions,
  resolved: ResolvedAgentCoreRuntime,
  loaded: LocalStateRecord | undefined,
  host: string,
  port: number,
  event: unknown,
  sessionId: string
): Promise<Record<string, string> | undefined> {
  if (!options.sigv4) return undefined;
  if (options.bearerToken) {
    throw new CdkdError(
      `--sigv4 and --bearer-token are mutually exclusive: pick one inbound auth.`,
      'LOCAL_INVOKE_AGENTCORE_AUTH_CONFLICT'
    );
  }
  if (resolved.jwtAuthorizer) {
    getLogger().warn(
      `Runtime '${resolved.logicalId}' declares a customJwtAuthorizer; --sigv4 ignored (JWT path takes precedence).`
    );
    return undefined;
  }
  const region = canonicalizeRegion(
    options.region ??
      options.stackRegion ??
      namedEnvAwsRegion() ??
      process.env['AWS_DEFAULT_REGION'] ??
      resolved.stack.region ??
      emulatorDefaultRegion()
  );
  if (!region) {
    throw new CdkdError(
      `--sigv4: no region resolved for the AgentCore signing scope. ` +
        `Pass --region '<region>', set AWS_REGION, or use --from-cfn-stack with a region-bound stack.`,
      'LOCAL_INVOKE_AGENTCORE_SIGV4_NO_REGION'
    );
  }
  const credentials = await resolveHostCredentialsForSigV4(options, resolved, loaded, region);
  const signed = await signAgentCoreInvocation({
    credentials,
    region,
    host,
    port,
    path: '/invocations',
    body: JSON.stringify(event ?? {}),
    sessionId,
  });
  const headers: Record<string, string> = {
    Authorization: signed.authorization,
    'X-Amz-Date': signed.amzDate,
    'X-Amz-Content-Sha256': signed.amzContentSha256,
  };
  if (signed.amzSecurityToken) headers['X-Amz-Security-Token'] = signed.amzSecurityToken;
  getLogger().info(`Signed /invocations with SigV4 (region=${region}).`);
  return headers;
}

export function sigv4NoCredentialsRefusal(args: {
  assumedRolePublished: boolean;
  profileAlreadyPassed: boolean;
}): CdkdError {
  const exportPair = `set AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY in your shell before running cdkd (the snapshot cdkd puts back is taken before it assumes the role, so exporting them afterwards is too late)`;
  const profileRemedy = args.profileAlreadyPassed ? '' : `pass --profile '<name>', `;
  // cdkd-profile-display: `profileRemedy` is a LITERAL, not the user's value --
  // either the empty string or the fixed advice `pass --profile '<name>', `, in
  // which `<name>` is a placeholder the reader substitutes. This function takes
  // two booleans and nothing else, so no argv can reach either interpolation
  // below. Its doc comment above says why it is PURE, which is the same fact.
  return new CdkdError(
    args.assumedRolePublished
      ? `--sigv4: no AWS credentials available to sign the request as YOU. ` +
          `AWS_ACCESS_KEY_ID is set in this process, but cdkd set it: it holds the --role-arn ` +
          `assumed role, and this signature is what the emulated agent sees as its INVOKER, so ` +
          `cdkd deliberately will not sign as that role. Your own credentials carried no static ` +
          `triple before the assume — an SSO / IAM Identity Center, EC2 instance or ECS ` +
          `container chain, or a profile you exported rather than passed — so there is nothing ` +
          `to put back. To fix: ${profileRemedy}pass --assume-role '<arn>', or ${exportPair}.`
      : `--sigv4: no AWS credentials available to sign the request. To fix: ` +
          `${exportPair}, ${profileRemedy}or pass --assume-role '<arn>'.`,
    'LOCAL_INVOKE_AGENTCORE_SIGV4_NO_CREDENTIALS'
  );
}

export async function resolveHostCredentialsForSigV4(
  options: LocalInvokeAgentCoreOptions,
  resolved: ResolvedAgentCoreRuntime,
  loaded: LocalStateRecord | undefined,
  region: string
): Promise<SigV4Credentials> {
  const logger = getLogger();
  const emulatorKeys = localAwsEmulatorCredentials();
  if (emulatorKeys) {
    return {
      accessKeyId: emulatorKeys.accessKeyId,
      secretAccessKey: emulatorKeys.secretAccessKey,
      ...(emulatorKeys.sessionToken && { sessionToken: emulatorKeys.sessionToken }),
    };
  }
  const assumeRoleArn = resolveAssumeRoleArn(options, resolved, loaded);
  if (assumeRoleArn) {
    try {
      return await assumeAgentCoreExecutionRole(assumeRoleArn, region, options.emulateRoleVia);
    } catch (err) {
      logger.warn(
        assumeRoleFallbackWarning({
          assumeRoleArn,
          purpose: '--sigv4 signing',
          error: err,
          profile: options.profile,
          fallbackWithoutProfile: 'shell credentials',
        })
      );
    }
  }
  if (options.profile) {
    const creds = await resolveProfileCredentials(options.profile);
    if (creds?.accessKeyId && creds.secretAccessKey) {
      return {
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
        ...(creds.sessionToken && { sessionToken: creds.sessionToken }),
      };
    }
  }
  // Use the caller's credentials, not `process.env`: `--role-arn` overwrites it, and this
  // signature is the agent's invoker.
  const shellCredentials = callerEnvCredentials();
  if (shellCredentials) {
    return {
      accessKeyId: shellCredentials.accessKeyId,
      secretAccessKey: shellCredentials.secretAccessKey,
      ...(shellCredentials.sessionToken && { sessionToken: shellCredentials.sessionToken }),
    };
  }
  throw sigv4NoCredentialsRefusal({
    assumedRolePublished: envCredentialsAreAssumedRole(),
    profileAlreadyPassed: options.profile !== undefined,
  });
}
