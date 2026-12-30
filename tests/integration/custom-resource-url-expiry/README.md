# custom-resource-url-expiry

A provider-framework custom resource that finishes after the deploy credentials
that signed its response URL expired
([#9785](https://github.com/go-to-k/cdkd/issues/9785)).

## Flow

1. Deploy the provider alone.
2. Add the custom resource, with a profile whose `credential_process` states a
   seven minute expiry first and the real one later. The handler finishes after
   cdkd renewed the URL. The old waiter execution is `ABORTED`, a second one
   `SUCCEEDED`, and the deploy reads the answer.
3. Redeploy unchanged: no execution starts.
4. Destroy: nothing is left.

The credentials themselves stay valid, so the fixture proves the renewal and
not S3's refusal. The issue holds the measured refusal.
