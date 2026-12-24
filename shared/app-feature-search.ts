import { APP_FEATURES, type AppFeature } from "./app-features.ts";

const FILLER = new Set(["seira", "the", "and", "for", "how", "what", "where", "does", "do", "is", "are", "my", "in", "of", "to", "me", "can", "you", "about", "mean", "meant"]);

function words(text: string): string[] {
  return [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 1 && !FILLER.has(word)).map((word) => (word.length > 3 ? word.replace(/s$/, "") : word)))];
}

function score(feature: AppFeature, query: string, queryWords: readonly string[]): number {
  const name = feature.name.toLowerCase();
  const place = feature.place.toLowerCase();
  const does = feature.does.toLowerCase();
  const tools = (feature.tools ?? []).join(" ");
  let total = name.includes(query) || feature.id === query ? 10 : 0;
  for (const word of queryWords) {
    if (name.includes(word) || feature.id.includes(word)) total += 5;
    if (place.includes(word)) total += 3;
    if (tools.includes(word)) total += 2;
    if (does.includes(word)) total += 1;
  }
  return total;
}

/** The features that best match `query`, highest score first, at most `limit`. With no usable words it returns every
 * feature in catalog order, so a bot can read the whole list. */
export function findAppFeatures(query: string, limit = 5): AppFeature[] {
  const queryWords = words(query);
  if (!queryWords.length) return [...APP_FEATURES];
  const phrase = queryWords.join(" ");
  return APP_FEATURES.map((feature) => ({ feature, score: score(feature, phrase, queryWords) }))
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((hit) => hit.feature);
}
