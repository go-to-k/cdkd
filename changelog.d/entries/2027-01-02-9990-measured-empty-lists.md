- **Four more lists a template declares empty no longer fail the deploy** (issue
  [#9990](https://github.com/go-to-k/cdkd/issues/9990), recurrence of
  [#8631](https://github.com/go-to-k/cdkd/issues/8631)). CloudFormation deploys
  each as if it were left out; cdkd sent it and AWS refused it, or cdkd refused
  it itself. They are `And` and `Or` at any depth of a budget's
  `FilterExpression`, `EventCategories` of a trail's insight selector,
  `NonKeyAttributes` of a DynamoDB table's vector index, and `Certificates` of a
  listener certificate, which now creates, imports and destroys with nothing in
  it. State keeps what the template declares, and where AWS omits such a list (an
  S3 website's `RoutingRules` too) `cdkd drift` and the check after an update no
  longer report it as a difference.
  Changed: `src/provisioning/refused-empty-lists.ts`, the budget, trail, table
  and listener certificate providers.
  Tests: the SDK wire tests, whose ledger (`sdk-wire-empty-lists.ts`) now holds
  the measured answer for over 200 more lists; integs `declared-empty-lists` and
  `listener-cert-vgw-propagation`.
