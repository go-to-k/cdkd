# cc-oversized-update

Cloud Control creates a resource with a long definition, but refuses an
update whose patch is longer than 262,144 characters. CloudFormation updates the
same resource ([#9970](https://github.com/go-to-k/cdkd/issues/9970)).

- `AWS::WAFv2::IPSet` with 7,000 addresses: cdkd sends Cloud Control only the
  entries that changed. When all of them change, it sends the list to WAF.
- `AWS::CloudWatch::Dashboard` with 400 widgets and
  `AWS::NetworkFirewall::RuleGroup` with 2,800 rules: cdkd sends the long
  property through the service's own API.
- A second dashboard of 47,000 characters holds a secret reference and a Markdown
  rule (`***`): cdkd once matched such a text with a regular expression too long
  for the JavaScript engine ([#9973](https://github.com/go-to-k/cdkd/issues/9973)).
- A third dashboard holds a secret of 40,000 characters, which `verify.sh` creates.
  cdkd searches what it saves for that value.

`verify.sh` creates them, changes them, has a deploy that changes all of them
fail and roll back, reverts dashboards changed by hand, and destroys the stack.
