# Drift revert of a create-only property E2E Test

Real-AWS test for go-to-k/cdkd#7989 and go-to-k/cdkd#8076: `cdkd drift --revert` must not send an
update for a drifted create-only property, which only a replacement can put
back.

## What it does

1. `cdkd deploy` a VPC, a DHCP options set and their
   `AWS::EC2::VPCDHCPOptionsAssociation` (routed through Cloud Control).
2. Out of band: re-associate the VPC with the `default` DHCP options, and turn
   off the VPC's `EnableDnsHostnames`.
3. `cdkd drift` reports both (exit 1).
4. `cdkd drift --revert --yes`: the VPC is reverted, the association is
   refused in the plan and in the run (`⊘ ... create-only property
   DhcpOptionsId drifted`, the re-create remedy, no `AWS update failed`),
   exit 2. AWS still holds `default` (nothing was sent) and
   `EnableDnsHostnames` is `true` again.
5. The association is put back by hand; `cdkd drift` is clean (exit 0).
6. go-to-k/cdkd#8076: `cdkd deploy -c domain=...` replaces the DHCP options
   set and the association (a new identifier on the VPC's one DHCP options
   slot); the VPC is on the new options set, not `default`. Then a deploy
   replacing it again beside a queue AWS refuses (`-c fail=1`) fails and rolls
   back: state names the previous options set and the VPC is on it, the
   rollback re-created the old association, the failed deploy's options set is
   gone, and `cdkd drift` is clean. The same again under `--no-rollback`
   followed by `cdkd rollback --force`.
7. `cdkd destroy --force`, then the VPC and the DHCP options are gone.

## Run

```bash
tests/integration/drift-revert-create-only/verify.sh
```
