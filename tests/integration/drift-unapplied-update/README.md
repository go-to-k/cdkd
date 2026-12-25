# drift-unapplied-update

A Cloud Map service whose `DnsConfig.RoutingPolicy` changes MULTIVALUE ->
WEIGHTED (go-to-k/cdkd#8610).

`UpdateService` has no member for the routing policy: the update reports
success and the service keeps MULTIVALUE, as CloudFormation leaves it
(go-to-k/cdkd#5373). The state record then holds WEIGHTED while AWS holds
MULTIVALUE. Before #8610 the read right after the update became the drift
baseline, so `cdkd drift` reported no drift. Now the deploy names `DnsConfig`
unsettled and drift compares it against the record.

## What it verifies

1. **Phase 1 (deploy)**: RoutingPolicy MULTIVALUE; `cdkd drift` is clean.
2. **Phase 2 (deploy, `CDKD_TEST_UPDATE=true`)**: the deploy warns that the
   read after the update still shows the previous `DnsConfig`; AWS keeps
   MULTIVALUE; the record holds WEIGHTED with `unsettledProperties:
   ["DnsConfig"]`.
3. **Phase 3 (drift)**: `cdkd drift --json` exits 1 and reports `Service` at
   `DnsConfig`.
3b. **Redeploy (`CDKD_TEST_UPDATE=true`)**: the mark persists and drift still
   exits 1.
3c. **drift --revert**: sends `DnsConfig` again, says that AWS did not apply it
   (exit 2) and keeps the mark.
4. **Phase 4 (drift --accept)**: the mark is cleared and drift is clean.
5. **Phase 5 (SDK-route removal, go-to-k/cdkd#9108)**: a deploy with
   `CDKD_TEST_DESC=true` sets `Description`, the next drops it; the record is
   then seeded as a capture whose read still showed it leaves it (the old value
   in `observedProperties`, `sdkRemovalShownKeys: ["Description"]`).
   5a. With no description in AWS, `drift --revert` refuses `Description`
   (exit 2) and puts nothing back.
   5b. After an out-of-band description, `drift --revert` refuses it again,
   marks it unsettled, and the next deploy removes it.
   5c. With `Description` declared again and AWS holding it as `cdkd-desc` (a
   spelling drift does not fold), the record is seeded with a stale baseline
   and `sentUnshownKeys: ["Description"]`; `drift --revert` refuses it and
   marks it unsettled, and the next deploy sends `cdkd desc` again.
6. **Phase 6 (destroy)**: the service, namespace, VPC and state file are gone.

## Run

```bash
STATE_BUCKET=<bucket> AWS_REGION=us-east-1 ./verify.sh
```
