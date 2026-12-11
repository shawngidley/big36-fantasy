import type { CfbdGame, CfbdPlay, CfbdPlayStat, CfbdRosterAthlete } from "./cfbd";
import { getRegularSeasonGames, getRoster, getWeekPlays, getWeekPlayStats } from "./cfbd";
import { calculateEventScore } from "./league-scoring";
import { b36Positions, getScoringRulesForEvent } from "./league-data";
import { finalShutoutCandidates, indexPlayStatsByPlayId, isSupersededInterceptionPlay, mapLivePlayToCandidates, normalizeSchoolForComparison, statsForPlay, type LivePosition } from "./live-scoring";

// Draft research from the site's own scoring model.
//
// The 2025 research rows were built outside the site from several sources over several weeks.
// For the 2026 playoff draft the site has something closer to what owners actually score: it
// replays every regular-season game of each school in the pool through the same live-scoring
// logic that posts points on Saturdays (mapLivePlayToCandidates plus finalShutoutCandidates),
// under the league's scoring rules, and sums per school and position. That is the site's model,
// not the NCAA-audited ledger, and the rows say so in source_note; on audited weeks it has been
// within a few points of the book for most groups, which is what draft research needs.
//
// Cost: two CFBD calls per regular-season week (plays, play stats) plus one roster call per
// school (served from the all-teams roster cache), about 35 calls for twelve schools.

export type ResearchReplayRow = {
  season: number;
  school_name: string;
  position: LivePosition;
  official_points: number;
  normalized_points: number;
  normalization_factor: number;
  eligible_games: number;
  event_counts: Record<string, number>;
  stat_summary: Record<string, unknown>;
  source_note: string;
};

export type ResearchReplayDeps = {
  getGames?: (season: number) => Promise<CfbdGame[]>;
  getPlays?: (season: number, week: number) => Promise<CfbdPlay[]>;
  getPlayStats?: (season: number, week: number) => Promise<CfbdPlayStat[]>;
  getRosterForSchool?: (school: string, season: number) => Promise<CfbdRosterAthlete[]>;
  rulesFor?: typeof getScoringRulesForEvent;
};

export async function replaySeasonResearch(input: { season: number; schools: readonly string[]; deps?: ResearchReplayDeps }): Promise<{ rows: ResearchReplayRow[]; weeksReplayed: number[]; gamesReplayed: number }> {
  const deps = input.deps ?? {};
  const getGames = deps.getGames ?? ((season: number) => getRegularSeasonGames(season, "regular"));
  const getPlays = deps.getPlays ?? ((season: number, week: number) => getWeekPlays(season, week, "regular"));
  const getPlayStats = deps.getPlayStats ?? ((season: number, week: number) => getWeekPlayStats(season, week, "regular"));
  const getRosterForSchool = deps.getRosterForSchool ?? ((school: string, season: number) => getRoster(school, season));
  const rulesFor = deps.rulesFor ?? getScoringRulesForEvent;

  const wanted = new Map(input.schools.map(school => [normalizeSchoolForComparison(school), school]));
  const canonical = (team: string) => wanted.get(normalizeSchoolForComparison(team));
  const allGames = await getGames(input.season);
  const games = allGames.filter(game => game.completed && (canonical(game.homeTeam) || canonical(game.awayTeam)));
  const weeks = Array.from(new Set(games.map(game => game.week))).sort((a, b) => a - b);

  const rosters = new Map<string, CfbdRosterAthlete[]>();
  for (const school of input.schools) rosters.set(school, await getRosterForSchool(school, input.season));

  const points = new Map<string, number>();
  const counts = new Map<string, Record<string, number>>();
  const gamesPlayed = new Map<string, Set<number>>();
  const bump = (school: string, position: LivePosition, eventType: string, value: number) => {
    const key = `${school}::${position}`;
    points.set(key, (points.get(key) ?? 0) + value);
    const byType = counts.get(key) ?? {};
    byType[eventType] = (byType[eventType] ?? 0) + 1;
    counts.set(key, byType);
  };
  const selectionsFor = (school: string) => b36Positions.map(position => ({ schoolName: school, position: position as LivePosition }));

  for (const week of weeks) {
    const [plays, stats] = await Promise.all([getPlays(input.season, week), getPlayStats(input.season, week)]);
    const statsByPlayId = indexPlayStatsByPlayId(stats);
    for (const game of games.filter(game => game.week === week)) {
      const gamePlays = plays.filter(play => play.gameId === game.id);
      if (!gamePlays.length) continue;
      const poolSchools = [game.homeTeam, game.awayTeam].map(canonical).filter((school): school is string => Boolean(school));
      for (const school of poolSchools) {
        const set = gamesPlayed.get(school) ?? new Set<number>();
        set.add(game.id);
        gamesPlayed.set(school, set);
      }
      // Every school's offensive plays are processed, drafted or not: a pool school's defensive
      // credit comes from the OPPONENT's plays.
      const selectedSchoolPositions = poolSchools.flatMap(selectionsFor);
      for (const offense of [game.homeTeam, game.awayTeam]) {
        const roster = rosters.get(canonical(offense) ?? "") ?? [];
        const schoolPlays = gamePlays.filter((play, index) => play.offense === offense && !isSupersededInterceptionPlay(play, gamePlays[index + 1]));
        const candidates = schoolPlays.flatMap(play => mapLivePlayToCandidates({ play, stats: statsForPlay(statsByPlayId, play), roster, selectedSchoolPositions, provisional: false }));
        for (const candidate of candidates) {
          const school = canonical(candidate.schoolName);
          if (!school) continue;
          const rules = await rulesFor(candidate.eventType as never);
          const score = calculateEventScore(rules, { eventType: candidate.eventType as never, position: candidate.position, statValue: candidate.statValue, yardDistance: candidate.yardDistance });
          bump(school, candidate.position, candidate.eventType, score.points);
        }
      }
      for (const candidate of finalShutoutCandidates({ game, selectedSchoolPositions, provisional: false })) {
        const school = canonical(candidate.schoolName);
        if (!school) continue;
        const rules = await rulesFor(candidate.eventType as never);
        const score = calculateEventScore(rules, { eventType: candidate.eventType as never, position: candidate.position, statValue: candidate.statValue, yardDistance: candidate.yardDistance });
        bump(school, candidate.position, candidate.eventType, score.points);
      }
    }
  }

  const rows: ResearchReplayRow[] = [];
  for (const school of input.schools) {
    const played = gamesPlayed.get(school)?.size ?? 0;
    for (const position of b36Positions as readonly LivePosition[]) {
      const key = `${school}::${position}`;
      const total = Math.round((points.get(key) ?? 0) * 100) / 100;
      rows.push({
        season: input.season,
        school_name: school,
        position,
        official_points: total,
        normalized_points: total,
        normalization_factor: 1,
        eligible_games: played,
        event_counts: counts.get(key) ?? {},
        stat_summary: { model: "36 Football live-scoring replay", games_played: played, per_game: played ? Math.round((total / played) * 100) / 100 : 0 },
        source_note: `${input.season} regular season replayed through the 36 Football live-scoring model (CollegeFootballData plays). Full season, all ${played} games. Not the NCAA-audited ledger.`,
      });
    }
  }
  return { rows, weeksReplayed: weeks, gamesReplayed: games.length };
}
