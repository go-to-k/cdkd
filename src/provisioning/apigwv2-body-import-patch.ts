import { isDeepStrictEqual } from 'node:util';
import type { JsonPatchOp } from './json-patch-generator.js';

const API_TYPE = 'AWS::ApiGatewayV2::Api';

const DEFINITION_KEYS = ['Body', 'BodyS3Location'] as const;

const IMPORT_KEYS = [...DEFINITION_KEYS, 'BasePath', 'FailOnWarnings'] as const;

export interface ApiGatewayV2Reimport {
  body: string | undefined;
  fromS3: boolean;
  bodyS3Location: unknown;
  basePath: string | undefined;
  failOnWarnings: boolean | undefined;
}

export function isApiGatewayV2Import(
  resourceType: string,
  desired: Record<string, unknown>
): boolean {
  return (
    resourceType === API_TYPE &&
    DEFINITION_KEYS.some((key) => Object.prototype.hasOwnProperty.call(desired, key))
  );
}

/**
 * Cloud Control cannot patch an imported definition: use ReimportApi. It overwrites Description
 * from `info.description`, so re-add the declared one.
 */
export function splitApiGatewayV2ImportPatch(
  patch: JsonPatchOp[],
  previous: Record<string, unknown>,
  desired: Record<string, unknown>
): { rest: JsonPatchOp[]; reimport: ApiGatewayV2Reimport | undefined } {
  const importPaths = new Set<string>(IMPORT_KEYS.map((key) => `/${key}`));
  const rest = patch.filter((op) => !importPaths.has(op.path));
  const changed = IMPORT_KEYS.some((key) => !isDeepStrictEqual(previous[key], desired[key]));
  if (!changed) return { rest, reimport: undefined };
  if (
    Object.prototype.hasOwnProperty.call(desired, 'Description') &&
    !rest.some((op) => op.path === '/Description')
  ) {
    rest.push({ op: 'add', path: '/Description', value: desired['Description'] });
  }
  const body = desired['Body'];
  const basePath = desired['BasePath'];
  const failOnWarnings = desired['FailOnWarnings'];
  return {
    rest,
    reimport: {
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      fromS3: Object.prototype.hasOwnProperty.call(desired, 'BodyS3Location'),
      bodyS3Location: desired['BodyS3Location'],
      basePath: typeof basePath === 'string' ? basePath : undefined,
      failOnWarnings:
        failOnWarnings === true || failOnWarnings === 'true'
          ? true
          : failOnWarnings === false || failOnWarnings === 'false'
            ? false
            : undefined,
    },
  };
}

export interface ApiGatewayV2DefinitionObject {
  bucket: string;
  key: string;
  version: string | undefined;
  etag: string | undefined;
}

export function apiGatewayV2DefinitionObject(
  location: unknown
): ApiGatewayV2DefinitionObject | undefined {
  if (location === null || typeof location !== 'object' || Array.isArray(location)) {
    return undefined;
  }
  const { Bucket, Key, Version, Etag } = location as Record<string, unknown>;
  if (typeof Bucket !== 'string' || Bucket === '' || typeof Key !== 'string' || Key === '') {
    return undefined;
  }
  if (Version !== undefined && typeof Version !== 'string') return undefined;
  if (Etag !== undefined && typeof Etag !== 'string') return undefined;
  return {
    bucket: Bucket,
    key: Key,
    version: Version === '' ? undefined : Version,
    etag: Etag === '' ? undefined : Etag,
  };
}
