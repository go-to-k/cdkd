- **An update that changes only tags no longer fails on an ElastiCache subnet
  group, or near the limit of 50 tags** (issues
  [#10001](https://github.com/go-to-k/cdkd/issues/10001),
  [#10002](https://github.com/go-to-k/cdkd/issues/10002)). ElastiCache refuses a
  `ModifyCacheSubnetGroup` that changes nothing ("No modifications were
  requested"), so a deploy or `cdkd drift --revert` that changed only the tags of
  an `AWS::ElastiCache::SubnetGroup` always failed. cdkd now takes that answer as
  "nothing else to change" and writes the tags. On a Glue resource, an S3 vector
  bucket and an FSx file system, cdkd added the new tags before it removed the old
  ones, so replacing tags failed when both together were over 50, although the
  template was within the limit. The removal now goes first, as it does on every
  other type. The same order now holds for the tags cdkd corrects after it creates
  a Bedrock AgentCore runtime.
  Changed: `src/provisioning/providers/elasticache/subnet-group.ts`,
  `glue/shared.ts`, `s3-vectors-provider.ts`, `fsx-filesystem/aliases.ts`,
  `agentcore-runtime/create-tags.ts`.
  Tests: `tests/unit/provisioning/tag-removal-before-add-10002.test.ts` reads
  every provider for the order; integ `tag-only-updates`.
