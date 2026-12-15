// Helpers for review ratings, which JS-SummarizeRatings loads through IncludeURL
function averageRating(ratings) {
  if (!ratings.length) return 0;
  var sum = 0;
  for (var i = 0; i < ratings.length; i++) sum += ratings[i];
  return Math.round((sum / ratings.length) * 10) / 10;
}
