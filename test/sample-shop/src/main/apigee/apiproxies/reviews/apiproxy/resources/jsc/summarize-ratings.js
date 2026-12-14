// Adds a rating summary to the review list. Written like Node.js code, which
// Rhino 1.7.13 in Apigee does not run as intended.
var reviews = JSON.parse(context.getVariable('response.content') || '[]');
// expect apigee/rhino-syntax: let needs languageVersion VERSION_1_7
let ratings = [];
for (var i = 0; i < reviews.length; i++) {
  // expect apigee/rhino-const: every iteration keeps the first rating
  const rating = Number(reviews[i].rating);
  ratings.push(rating);
}

// expect apigee/rhino-template: Rhino keeps ${…} as text
var summary = `Average rating: ${averageRating(ratings)}`;
// expect apigee/list-value: a missing property is an object, so the test is always true
if (properties.includeCount) {
  summary += ' (' + ratings.length + ' reviews)';
}
// expect apigee/rhino-builtins: Apigee has no console
console.log(summary);
context.setVariable('reviews.summary', summary);
