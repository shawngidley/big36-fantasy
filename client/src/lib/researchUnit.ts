// Research rows built by the site's own season replay (server/research-replay.ts) carry
// stat_summary.model = "36 Football live-scoring replay" and cover every regular-season game
// at normalization factor 1. The 2025 archive rows were built outside the site and normalize
// to the first 12 eligible games, so page copy describes whichever kind it is showing.
export const FULL_SEASON_REPLAY_MODEL = "36 Football live-scoring replay";
export function isFullSeasonReplay(statSummary: Record<string, unknown> | null | undefined) {
  return statSummary?.model === FULL_SEASON_REPLAY_MODEL;
}
