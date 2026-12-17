# servicediscovery integration test

Exercises the issue #609 backfill of
`AWS::ServiceDiscovery::Service.ServiceAttributes` — a key->value map applied
via the post-create `UpdateServiceAttributes` control-plane call (not accepted
by `CreateService`).

Stack: a bare VPC, an `AWS::ServiceDiscovery::PrivateDnsNamespace`, and an
`AWS::ServiceDiscovery::Service` (L1 `CfnService`) carrying
`serviceAttributes: { team: 'cdkd', tier: 'backend' }` and a `description`,
plus five more services for the removal phases: `cdkd-svcdisc-ttl` and
`cdkd-svcdisc-refused` in the private namespace, and `cdkd-svcdisc-hc` and
`cdkd-svcdisc-hc-removed` (with a `healthCheckConfig`) in an
`AWS::ServiceDiscovery::PublicDnsNamespace`, since a Route 53 health check is
only accepted there.

A `NamelessService` declares no `name` (go-to-k/cdkd#5348): the deploy must
create it under the generated `ServiceDiscoveryStack-NamelessService-<12 hex>`,
and every later phase must keep that name and service.

`verify.sh` deploys, asserts the attributes reached AWS via
`get-service-attributes`, then runs three cumulative removal phases
(`CDKD_TEST_REMOVAL=removed`, `combined`, `refused`) that follow
CloudFormation's handler as AWS fixed it on 2026-12-10 (go-to-k/cdkd#8559):

- `removed`: a `description` removed on its own, a `healthCheckConfig` removed
  beside an unchanged declared `description`, and a `description` removed
  beside a DnsRecords TTL change are all cleared, and the TTL change is
  applied. A `healthCheckConfig` removed beside an unchanged `description`
  read from a secret or a `NoEcho` parameter is cleared too, and the
  `description` keeps its resolved value (go-to-k/cdkd#5112). Also in this
  phase, `cdkd-svcdisc-pinned-dns` moves its `dnsConfig.namespaceId` to the
  public namespace and switches `dnsConfig.routingPolicy` from `MULTIVALUE` to
  `WEIGHTED` (go-to-k/cdkd#5373). `UpdateService` cannot change either, and
  CloudFormation finishes the update without applying them, so the service
  keeps its id, namespace and policy. The deploy must warn that both changes
  were not applied.
- `combined`: a `description` removed beside a `healthCheckConfig` change is
  cleared.
- `refused`: a `dnsConfig` removed beside an unchanged `description` is
  refused by cdkd before any AWS call (AWS refuses it with `Service dns config
  cannot be null`, and CloudFormation's update fails), and the service is
  unchanged.

Then it destroys and confirms a clean teardown.

Run via the repo skill: `/run-integ servicediscovery`.
