// Sorts reviews by helpful votes. VERSION_ES6 allows for…of, but Apigee lacks
// the built-in objects of ES2015 even in that version.
var reviews = JSON.parse(context.getVariable('response.content') || '[]');
// expect apigee/rhino-builtins: Map is missing in every languageVersion
var votes = new Map();
for (var review of reviews) {
  votes.set(review.id, review.helpful || 0);
}
reviews.sort(function (a, b) {
  return votes.get(b.id) - votes.get(a.id);
});
context.setVariable('response.content', JSON.stringify(reviews));
