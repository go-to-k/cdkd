- **`cdkd drift --aws-emulator` no longer records or prints a listener's OIDC client secret, and no longer empties it on a revert.**
  AWS Emulator's `DescribeListeners` returns an `authenticate-oidc` default
  action's `ClientSecret`, which the schema declares write-only and AWS never
  returns, so with `--aws-emulator` the plaintext secret reached
  `observedProperties`, `cdkd drift` and `drift --json` output, and
  `drift --accept` records. The listener read-back now leaves it out (a no-op
  on AWS), and on AWS Emulator drift compares a listener's default actions
  without `ClientSecret` / `UseExistingClientSecret`, so a template or an
  older capture holding it reads clean. `cdkd drift` and `cdkd state show
  --json` also take an older capture out of the state they load: a read-back
  always, and with `--aws-emulator` a value an older `cdkd import` recorded
  as the listener's properties. So `--accept` on a stack with drift writes
  the state back without it and `--revert` never resends it; otherwise the
  state keeps it until the listener is next updated (or, for a read-back,
  until `cdkd state refresh-observed`). Because the emulator accepts an OIDC
  action without a secret and leaves the secret empty, a `drift --revert` (a
  port-only one included, as the update sends the default actions whole) or
  a rollback that would send one is refused on AWS Emulator before any
  write, as for a listener rule. Nothing changes on AWS, where a revert
  still sends the template's secret
  ([#8399](https://github.com/go-to-k/cdkd/issues/8399)).
