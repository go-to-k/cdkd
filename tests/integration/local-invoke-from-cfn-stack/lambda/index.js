// Echoes back the env vars the container saw. The integ asserts that
// TABLE_NAME is the deployed DynamoDB table's actual physical name (not
// the literal string "${Token[...]}" or the unresolved intrinsic shape),
// and TABLE_ARN its ARN (issue #8377). Behind API Gateway (a proxy event
// carries `requestContext`) the same payload is the response body.
exports.handler = async (event) => {
  const payload = {
    tableName: process.env.TABLE_NAME ?? 'unset',
    tableArn: process.env.TABLE_ARN ?? 'unset',
    staticValue: process.env.STATIC_VALUE ?? 'unset',
  };
  if (event && event.requestContext) {
    return { statusCode: 200, body: JSON.stringify(payload) };
  }
  return { ...payload, event };
};
