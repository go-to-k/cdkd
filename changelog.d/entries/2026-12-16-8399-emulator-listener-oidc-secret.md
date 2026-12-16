- **`cdkd drift --aws-emulator` no longer records or prints a listener's OIDC client secret, and no longer empties it on a revert.**
  AWS Emulator's `DescribeListeners` returns an `authenticate-oidc` default
  action's `ClientSecret`, which the schema declares write-only and AWS never
  returns, so with `--aws-emulator` the plaintext secret reached
  `observedProperties`, `cdkd drift` and `drift --json` output, and
  `drift --accept` records. `elbv2/read-state.ts` now leaves it out of the
  listener read-back (a no-op on AWS), and drift compares a listener's default
  actions without `ClientSecret` / `UseExistingClientSecret` on both sides, so
  a record captured before this change reads clean. `cdkd drift` also takes
  such an older capture out of the state it loads, so `--accept` on a stack
  with drift writes the state back without it and `--revert` never resends
  it, and `cdkd state show --json` leaves it out; otherwise the state keeps it
  until the listener is next updated, or until `cdkd state refresh-observed`. Because the emulator accepts an
  OIDC action without a secret and leaves the secret empty, a `drift --revert`
  (a port-only one included, as the update sends the default actions whole)
  or a rollback that would send one is refused on AWS Emulator before any
  write, as for a listener rule; on AWS the single `ModifyListener` refuses
  it itself, so nothing changes there
  ([#8399](https://github.com/go-to-k/cdkd/issues/8399)).
