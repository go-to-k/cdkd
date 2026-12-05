- **CloudFront distributions now get CloudFormation's default for each member the API requires and the template omits, and a removed Lambda@Edge `IncludeBody` keeps its live value (issues [#7741](https://github.com/go-to-k/cdkd/issues/7741), [#7742](https://github.com/go-to-k/cdkd/issues/7742))** -- `src/provisioning/providers/cloudfront-distribution/convert.ts`, `update-config.ts`, `shared.ts`. CloudFormation fills these members, and cdkd sent them omitted, which the CloudFront API refused. The refusal failed a create, a removal of the member, and even an update that did not touch it. cdkd now sends CloudFormation's value for each one:
  - a cache behavior without a cache policy gets `MinTTL` 0, `DefaultTTL` 86400 and `MaxTTL` 31536000;
  - its `ForwardedValues` gets empty `Headers` and `QueryStringCacheKeys`, and `Cookies` `Forward: none`;
  - a custom error response gets `ErrorCachingMinTTL` 300;
  - an S3 origin gets an empty `OriginAccessIdentity`;
  - a `GeoRestriction` without `Locations` ends on `none`;
  - the default certificate gets `MinimumProtocolVersion` TLSv1.

  A custom origin without `OriginSSLProtocols` still gets CloudFront's TLSv1 to TLSv1.2, not CloudFormation's SSLv3 and TLSv1, which would limit the connection to the origin to TLS 1.0. Removing `IncludeBody` from a Lambda@Edge association used to reset it to false. It now keeps the live value, as CloudFormation does. A rollback that restores a template without `IncludeBody` restores the value recorded before the failed deploy.
