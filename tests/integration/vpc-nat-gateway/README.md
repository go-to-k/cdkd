# vpc-nat-gateway

Integration test for the `AWS::EC2::NatGateway` SDK provider added in
v0.31.

## What it covers

| Code path | How |
|-----------|-----|
| `CreateNatGateway` + `applyTags` | Default deploy |
| `waitUntilNatGatewayAvailable` | Default deploy (no `--no-wait`) |
| `--no-wait` skip on create | Deploy with `--no-wait` |
| `DeleteNatGateway` + `waitUntilNatGatewayDeleted` | Destroy (always waits — `--no-wait` is deploy-only) |
| Multi-route / shared-NAT topology | Both PrivateEgress subnets use the same public zonal NAT across two AZs |
| `MaxDrainDurationSeconds` auto-route (issue #1411) | Second, L1-only NAT gateway sets it; must be provisioned via Cloud Control API |
| Heterogeneous routing in one stack | The public zonal and regional gateways use the SDK. The private drain gateway uses Cloud Control |
| `cdkd drift` Elastic IP reader (issue #4447) | The EIPs compare clean after deploy; `DriftProbeEip`, released out of band, reports `deleted` with exit 1 |
| Fix-forward of a failed NAT gateway / Elastic IP CREATE (issue #4606) | `INJECT_NAT_ORPHAN` / `INJECT_EIP_ORPHAN` add a resource whose CREATE fails after AWS made it (`--no-rollback`, journaled); the `*_FIX_FORWARD` redeploy under the same logical id succeeds, deletes the earlier one and exits 0 |
| Regional NAT addresses (#2762) | Add and remove a zone, then swap the only address. Check that the gateway ID stays the same and the new address associates before the old one is released. |

## Stack shape

```text
VPC (10.50.0.0/16, 2 AZs)
├─ Public Subnet × 2  (one carries the NAT)
├─ PrivateEgress Subnet × 2  (default route → NAT)
├─ Internet Gateway
├─ EIP  (public zonal NAT)
├─ EIP × 2  (regional NAT)
├─ EIP  (`DriftProbeEip`, unassociated — released out of band by the drift arm)
├─ NAT Gateway × 1  (public zonal, L2 — SDK)
├─ NAT Gateway × 1  (public regional, L1 — SDK)
└─ NAT Gateway × 1  (private, L1 `CfnNatGateway` with
                     `MaxDrainDurationSeconds` — the Cloud Control path)
```

No Lambda or EC2 — keeps the test focused on the NAT provider. The
`vpc-lambda-cr-race` integ already covers Lambda + Custom Resource
race conditions.

## `MaxDrainDurationSeconds` (issue #1411)

The SDK cannot set `MaxDrainDurationSeconds` on `CreateNatGateway`.
The field applies to secondary address removal on a zonal gateway. The SDK
provider updates the zone addresses of a regional gateway in place, but it
does not use those operations to change a zonal gateway's drain timeout.
Declaring this property sends the private gateway through Cloud Control.

`verify.sh` asserts that routing rather than the value itself: the
CloudFormation registry schema lists
`/properties/MaxDrainDurationSeconds` under `writeOnlyProperties` and no
EC2 read API returns it, so a "read it back and compare" assertion is
structurally impossible. What is asserted instead:

1. the drain gateway is recorded `provisionedBy == 'cc-api'`,
2. the plain gateway stays `provisionedBy == 'sdk'`,
3. both gateways are live on AWS and the drain gateway reports the
   submitted `ConnectivityType` (proof the CC route forwarded the full
   property map),
4. both are deleted cleanly on destroy.

## Run

```bash
# Default (waits for NAT available state on deploy, deleted state on destroy):
/run-integ vpc-nat-gateway

# Manual --no-wait verification on deploy (CFN parity is bypassed on
# deploy; NAT continues provisioning asynchronously after cdkd returns).
# `--no-wait` is deploy-only — `cdkd destroy` does not accept it.
cd tests/integration/vpc-nat-gateway
vp install
node ../../../dist/cli.js deploy -y --no-wait
node ../../../dist/cli.js destroy -y
```

## Expected timing (us-east-1)

- Default deploy: ~125s (dominated by `waitUntilNatGatewayAvailable`)
- `--no-wait` deploy: ~30s (skips the NAT available-state wait — 5x speedup)
- Destroy: ~95s (always waits for `deleted` state so VPC / IGW delete
  doesn't race with `DependencyViolation` from a still-`deleting`
  gateway holding ENI / EIP / route-table associations)
