- **A deploy that names a missing S3 object fails at once** (issue
  [#9928](https://github.com/go-to-k/cdkd/issues/9928), recurrence of
  [#9056](https://github.com/go-to-k/cdkd/issues/9056)). When a Lambda
  function's or layer's code object was not in S3, for example with
  `cdkd deploy --skip-assets` before `cdkd publish-assets`, cdkd sent the
  request again for 47 seconds before it failed. The deploy now fails on AWS's
  first answer. The same holds for a wrong object version, a code bucket in
  another region, and a missing file that a state machine, AppSync API or REST
  API is defined from. A missing bucket and a denied read are handled as before.
  So is a missing object for 15 minutes after the same run turned on a bucket's
  versioning, when S3 can briefly not find a new object.
  Changed: `src/deployment/retryable-errors/fresh-principal-provenance.ts`.
