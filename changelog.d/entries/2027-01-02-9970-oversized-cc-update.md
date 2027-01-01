- **A long rule group, dashboard or IP set can be updated** (issue
  [#9970](https://github.com/go-to-k/cdkd/issues/9970)). Cloud Control creates a
  long resource but refuses an update whose patch is longer than 262,144
  characters, and cdkd sends the whole property for any change inside it. So a
  Network Firewall rule group with 2,800 Suricata rules, a CloudWatch dashboard
  with 400 widgets or a WAF IP set with 7,000 IPv6 addresses could be created but
  never changed, while CloudFormation updates each. Above the limit cdkd now sends
  only the members and list entries that differ from the live resource. Where that
  is still too long, it sends the long property of a dashboard, an IP set or a
  stateful rule group through the service's own API. Otherwise the deploy fails
  before anything is sent, and the error names the limit, the property and what to
  do. Updates under the limit are sent as before.
  Changed: `src/provisioning/cloud-control/{compact-patch-ops,oversized-update,update}.ts`.
  Tests: `tests/unit/provisioning/{oversized-update-9970,compact-patch-ops-9970-pbt}.test.ts`;
  integ `cc-oversized-update`.
