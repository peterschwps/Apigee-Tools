// Tells the moderation service about a new review
var moderation = new Request(
  'https://moderation.shop.example/v1/reviews',
  'POST',
  { 'Content-Type': 'application/json' },
  context.getVariable('request.content')
);
var exchange = httpClient.send(moderation);
// expect apigee/wait-for-complete: blocks a message processor thread
exchange.waitForComplete();
// expect apigee/status-code: status.code is the string "202"
if (exchange.isSuccess() && exchange.getResponse().status.code === 202) {
  context.setVariable('review.moderation', 'queued');
}
