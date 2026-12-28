# Drift revert of VPN tunnel options E2E Test

Real-AWS test for go-to-k/cdkd#9614. EC2 keeps a tunnel option an update leaves
out, so `cdkd drift --revert` could not undo an option set by hand on a VPN
connection whose template declares none. The revert now sends the option's
default, and drift reads that default as unset.

## What it does

1. `cdkd deploy`: an unattached VPN gateway and two VPN connections, each with
   its own customer gateway. The first declares no tunnel option. The second
   declares one tunnel: its inside CIDR, a pre-shared key and
   `DPDTimeoutSeconds: 45`. The run generates the key and keeps it in a Secrets
   Manager secret, which the template references.
2. `cdkd drift` is clean.
3. With `aws ec2 modify-vpn-tunnel-options`, change every option that has a
   default on one tunnel of the first connection, and `StartupAction` on both
   tunnels of the second.
4. `cdkd drift` reports both connections (exit 1).
5. `cdkd drift --revert --yes` exits 0. EC2 shows the default of each changed
   option. The declared 45, the inside CIDRs and the digests of the pre-shared
   keys did not change.
6. `cdkd drift` is clean, though EC2 now returns the defaults. The key is in no
   cdkd output and not in the state.
7. `cdkd destroy`; the connections, the gateways and `state.json` are gone.

Each tunnel change takes about 10 minutes, and the tunnels of one connection
change one after the other, so a run takes about an hour.

## Run

```bash
/run-integ drift-vpn-tunnel-options
```
