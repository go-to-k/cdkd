- **An ACM certificate delete that AWS refuses for a moment no longer fails**
  (issue [#9994](https://github.com/go-to-k/cdkd/issues/9994)) — ACM can answer
  a delete with "Concurrent Delete Certificate request received" when the
  certificate was requested seconds before, as when a failed deploy is rolled
  back. cdkd took that as final: the rollback of the certificate failed and the
  new certificate stayed. cdkd now sends the delete again for up to 31 seconds,
  on a rollback, a destroy, a replacement and the cleanup after a failed
  create.
