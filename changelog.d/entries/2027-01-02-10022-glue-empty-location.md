- **A Glue database with an empty `LocationUri` now deploys** (issue [#10022](https://github.com/go-to-k/cdkd/issues/10022)) — CloudFormation takes
  `LocationUri: ''` as if it were left out. cdkd sent it, and a create, or an
  update from a location to `''`, failed with `ValidationException`. cdkd now
  leaves an empty `LocationUri` out, which also clears a location the database had.
