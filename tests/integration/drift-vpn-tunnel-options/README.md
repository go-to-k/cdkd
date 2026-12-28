# Drift revert of VPN tunnel options E2E Test

Real-AWS test for go-to-k/cdkd#9614. EC2 keeps a tunnel option an update leaves
out, so `cdkd drift --revert` could not undo an option set by hand on a VPN
connection whose template declares none. The revert now sends the option's
default, and drift reads that default as unset.

## What it does

1. `cdkd deploy`: a customer gateway, an unattached VPN gateway and one VPN
   connection with no tunnel options.
2. `cdkd drift` is clean.
3. Change every option that has a default on one tunnel, with one
   `aws ec2 modify-vpn-tunnel-options`.
4. `cdkd drift` reports the connection (exit 1).
5. `cdkd drift --revert --yes` exits 0. EC2 shows the default of each option on
   the changed tunnel, and its inside CIDR and pre-shared key did not change.
6. `cdkd drift` is clean, though EC2 now returns the defaults.
7. `cdkd destroy`; the connection, both gateways and `state.json` are gone.

Each tunnel change takes about 10 minutes, so a run takes about 35 minutes.

## Run

```bash
/run-integ drift-vpn-tunnel-options
```
