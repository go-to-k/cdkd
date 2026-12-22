import type { JwtConfiguration, JwtConfigurationInput } from '@aws-sdk/client-api-gateway';

export function toSdkJwtConfiguration(value: unknown): JwtConfigurationInput | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) return value as JwtConfigurationInput;
  return {
    issuers: mapList(value['Issuers'], (issuer) => ({
      issuer: issuer['Issuer'],
      audiences: issuer['Audiences'],
      ...(issuer['AdditionalClaims'] !== undefined && {
        additionalClaims: mapList(issuer['AdditionalClaims'], (claim) => ({
          claimName: claim['ClaimName'],
          format: claim['Format'],
          ...(claim['Required'] !== undefined && { required: claim['Required'] }),
          ...(claim['ExpectedValues'] !== undefined && { expectedValues: claim['ExpectedValues'] }),
        })),
      }),
    })),
    defaultAlgorithms: value['DefaultAlgorithms'],
  } as JwtConfigurationInput;
}

export function fromSdkJwtConfiguration(config: JwtConfiguration): Record<string, unknown> {
  return {
    Issuers: (config.issuers ?? []).map((issuer) => ({
      Issuer: issuer.issuer,
      Audiences: issuer.audiences ?? [],
      ...(issuer.additionalClaims !== undefined && {
        AdditionalClaims: issuer.additionalClaims.map((claim) => ({
          ClaimName: claim.claimName,
          Format: claim.format,
          ...(claim.required !== undefined && { Required: claim.required }),
          ...(claim.expectedValues !== undefined && { ExpectedValues: claim.expectedValues }),
        })),
      }),
    })),
    DefaultAlgorithms: config.defaultAlgorithms ?? [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapList(
  value: unknown,
  map: (item: Record<string, unknown>) => Record<string, unknown>
): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((item) => (isRecord(item) ? map(item) : item));
}
