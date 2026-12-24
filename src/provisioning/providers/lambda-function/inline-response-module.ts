/**
 * CloudFormation adds its `cfn-response` / `cfnresponse` helper to an inline function's package.
 * Its source is not openly licensed, so these are cdkd's own modules with the same interface: never
 * paste AWS's text here. They must not log `Data` or the response URL, both of which hold secrets.
 */

export interface PackageFile {
  readonly name: string;
  readonly content: string;
}

/** The exact line `Status code: <n>` is what `response-upload-refusal.ts` matches in the log. */
export const NODE_RESPONSE_MODULE = String.raw`'use strict';
// Added by cdkd. Sends a custom resource response to the pre-signed ResponseURL.
exports.SUCCESS = 'SUCCESS';
exports.FAILED = 'FAILED';

var TIMEOUT_MS = 30000;

function target(responseUrl) {
  var URL = require('url').URL;
  try {
    return new URL(responseUrl);
  } catch (e) {
    // The original error carries the URL, which is a credential.
    throw new Error('cfn-response: event.ResponseURL is missing or not a valid URL');
  }
}

exports.send = function (event, context, responseStatus, responseData, physicalResourceId, noEcho) {
  var url = target(event.ResponseURL);
  var body = Buffer.from(
    JSON.stringify({
      Status: responseStatus,
      Reason: 'See the details in CloudWatch Log Stream: ' + context.logStreamName,
      PhysicalResourceId: physicalResourceId || context.logStreamName,
      StackId: event.StackId,
      RequestId: event.RequestId,
      LogicalResourceId: event.LogicalResourceId,
      NoEcho: noEcho || false,
      Data: responseData
    }),
    'utf8'
  );

  return new Promise(function (resolve, reject) {
    var finished = false;
    function finish(error) {
      if (finished) return;
      finished = true;
      if (error) console.log('Sending the response failed: ' + (error.code || error.name));
      // Node.js 24 and later have no context.done: there the returned promise ends the handler.
      if (typeof context.done === 'function') {
        context.done();
        resolve();
      } else if (error) {
        reject(error);
      } else {
        resolve();
      }
    }

    console.log('Response status: ' + responseStatus);
    try {
      var client = url.protocol === 'http:' ? require('http') : require('https');
      var request = client.request(
        {
          hostname: url.hostname.replace(/^\[|\]$/g, ''),
          port: url.port || undefined,
          path: url.pathname + url.search,
          method: 'PUT',
          // A pooled connection dies while Lambda freezes the environment, so never keep one.
          agent: false,
          timeout: TIMEOUT_MS,
          headers: { 'content-type': '', 'content-length': body.length }
        },
        function (response) {
          response.resume();
          console.log('Status code: ' + response.statusCode);
          finish();
        }
      );
      request.on('timeout', function () {
        request.destroy(Object.assign(new Error('The response upload timed out'), { code: 'ETIMEDOUT' }));
      });
      request.on('error', finish);
      request.end(body);
    } catch (e) {
      finish(e);
    }
  });
};
`;

export const PYTHON_RESPONSE_MODULE = String.raw`# Added by cdkd. Sends a custom resource response to the pre-signed ResponseURL.
import http.client
import json
import time
from urllib.parse import urlsplit

SUCCESS = "SUCCESS"
FAILED = "FAILED"

_RETRIED_STATUSES = (413, 429, 500, 503)
_RETRY_DELAYS = (0, 1.6, 3.2, 6.4, 12.8)
_TIMEOUT_SECONDS = 30


def send(event, context, responseStatus, responseData, physicalResourceId=None, noEcho=False, reason=None):
    response_url = event["ResponseURL"]
    body = json.dumps(
        {
            "Status": responseStatus,
            "Reason": reason or "See the details in CloudWatch Log Stream: " + str(context.log_stream_name),
            "PhysicalResourceId": physicalResourceId or context.log_stream_name,
            "StackId": event["StackId"],
            "RequestId": event["RequestId"],
            "LogicalResourceId": event["LogicalResourceId"],
            "NoEcho": noEcho,
            "Data": responseData,
        }
    ).encode("utf-8")

    print("Response status:", responseStatus)
    for delay in _RETRY_DELAYS + (None,):
        try:
            status = _put(response_url, body)
            print("Status code:", status)
            if status not in _RETRIED_STATUSES:
                return
        except Exception as error:
            # Never print str(error): it can carry the URL, which is a credential.
            print("Sending the response failed:", type(error).__name__, getattr(error, "strerror", None) or "")
            if not isinstance(error, (OSError, http.client.HTTPException)):
                return
        if delay is not None:
            time.sleep(delay)


def _put(response_url, body):
    url = urlsplit(response_url)
    client = http.client.HTTPConnection if url.scheme == "http" else http.client.HTTPSConnection
    connection = client(url.hostname, url.port, timeout=_TIMEOUT_SECONDS)
    try:
        path = url.path + ("?" + url.query if url.query else "")
        connection.request("PUT", path, body, {"content-type": "", "content-length": str(len(body))})
        return connection.getresponse().status
    finally:
        connection.close()
`;

const NODE_REQUIRE = /require\s*\(\s*(['"])(?:\.\/)?cfn-response(?:\.js)?\1\s*\)/;
const PYTHON_IMPORT = /import[ \t]+cfnresponse\b/;

/**
 * Files to add beside inline code saved with `extension`. As in CloudFormation, a commented-out
 * import counts, while ESM `import` and Python's `from cfnresponse import` do not.
 */
export function inlineResponseModuleFiles(
  source: string,
  extension: string
): readonly PackageFile[] {
  if (extension === '.py') {
    return PYTHON_IMPORT.test(source)
      ? [{ name: 'cfnresponse.py', content: PYTHON_RESPONSE_MODULE }]
      : [];
  }
  if (extension === '.js') {
    return NODE_REQUIRE.test(source)
      ? [
          { name: 'node_modules/cfn-response.js', content: NODE_RESPONSE_MODULE },
          { name: 'cfn-response.js', content: NODE_RESPONSE_MODULE },
        ]
      : [];
  }
  return [];
}
