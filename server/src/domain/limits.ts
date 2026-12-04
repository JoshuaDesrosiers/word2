// Shared limits and prices. Mirrored in the web client; change both together.
export const LIMITS = {
  titleMax: 80,
  bodyMin: 40,
  bodyMax: 60_000,
  tagsMax: 10,
  tagLenMax: 30,
  bioMax: 300,
  nameMax: 60,
  pasteMax: 140,          // a single paste longer than this is blocked by the client
  typedRatioMin: 0.85,    // typed / (typed + pasted)
  pageChars: 620,
  storyMin: 3,
  storyMax: 320,
  gameLengths: [12, 24, 40] as const,
  gameExtendBy: 12,
  gameLineMaxChars: 320,
  gameLineMinWords: 3,
  gameLineMaxWords: 45,
  collectionNameMax: 40,
  workTitleMax: 60,
  pageSize: 20,
  pageSizeMax: 50,
} as const;

export const PRICES = {
  patronMonthlyCents: 400,
  boost: { 1: 300, 3: 700, 7: 1400 } as Record<1 | 3 | 7, number>,
  boostWeight: 1.5,
  adBudgetMinCents: 500,
  adBudgetMaxCents: 500_000,
  cpmCents: { text: 400, video: 900 } as const,
} as const;

export const PRESET_COLORS = ['ember', 'tide', 'moss', 'orchid', 'dusk', 'citrus'] as const;

// tag families drive the "quietest family" exploration and jolt. Unknown tags ride along.
export const FAM: Record<string, string[]> = {
  imagination: ['fantasy', 'gothic', 'horror', 'fable', 'sci-fi'],
  inquiry: ['science', 'nature', 'history', 'philosophy'],
  conviction: ['politics', 'religion', 'radical', 'society'],
  interior: ['memoir', 'grief', 'family', 'love', 'craft'],
  everyday: ['humor', 'food', 'travel', 'work'],
};
export const TAG_FAM: Record<string, string> = Object.fromEntries(
  Object.entries(FAM).flatMap(([f, tags]) => tags.map((t) => [t, f])),
);
export const famOf = (tags: string[]): string => TAG_FAM[tags.find((t) => TAG_FAM[t]) ?? ''] ?? 'interior';
