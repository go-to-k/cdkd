// Deliberately never calls `awslambda.HttpResponseStream.from`: RIE then emits no prelude and cdkd
// must synthesize one.

export const handler = awslambda.streamifyResponse(async (event, responseStream) => {
  responseStream.setContentType('text/event-stream');
  responseStream.write(`data: ${JSON.stringify({ hello: 'world' })}\n\n`);
  responseStream.write(`data: ${JSON.stringify({ count: 2 })}\n\n`);
  responseStream.end();
});
