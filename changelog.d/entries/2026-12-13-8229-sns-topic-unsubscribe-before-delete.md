- **Deleting an SNS topic no longer leaves its subscriptions live**
  (go-to-k/cdkd#8229). `DeleteTopic` keeps a topic's subscriptions listed and
  delivering for minutes, so a same-name re-create (`--recreate-via-cc-api`,
  `--recreate-via-sdk-provider`, the update-failure fallback, `--replace`)
  delivered every message twice and left the old subscription untracked, even
  after `cdkd destroy`. The topic's delete now unsubscribes every subscription
  first and checks none is left, on the SDK route
  (`sns-topic/unsubscribe-before-delete.ts`), the Cloud Control route
  (`cloud-control/sns-topic-subscriptions.ts`) and the failed-create cleanup.
  A sweep the caller is not granted warns on a destroy and refuses any other
  delete; a topic with an archive policy, which `DeleteTopic` refuses, is left
  alone.
  Every entry of `child-of-recreated-parent.ts` now carries a live same-name
  re-create measurement; `AWS::Lambda::EventInvokeConfig` survives
  `DeleteFunction`, so a recreated function's config is left in place instead
  of re-created. Model: `specs/tla/topic-recreate`. Integ:
  `recreate-sns-topic-subscriptions`.
