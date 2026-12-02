import { englishDataset, englishRecommendedTransformers, RegExpMatcher } from "obscenity";

const englishMatcher = new RegExpMatcher({
  ...englishDataset.build(),
  ...englishRecommendedTransformers,
});

// Match Talkybot's censorFullWords behavior, including its word boundaries.
const censorFullWords = (text: string): string =>
  text
    .split(/\b/)
    .map((word) => (englishMatcher.hasMatch(word) ? "*".repeat(word.length) : word))
    .join("");

export default censorFullWords;
