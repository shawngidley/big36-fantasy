import { describe, expect, it } from "vitest";
import { replaySeasonResearch } from "./research-replay";
import { yearOneRules } from "./year-one-rules";
import type { CfbdGame, CfbdPlay, CfbdPlayStat } from "./cfbd";

const rules = yearOneRules.map((rule, index) => ({ ...rule, id: index + 1, pointsPerUnit: null, isActive: "true" as const }));
const rulesFor = async (eventType: string) => rules.filter(rule => rule.eventType === eventType) as never;

const game = (id: number, week: number, home: string, away: string, homePoints: number, awayPoints: number, extra: Partial<CfbdGame> = {}): CfbdGame => ({ id, season: 2026, week, seasonType: "regular", startDate: "2026-09-05T20:00:00Z", completed: true, homeTeam: home, awayTeam: away, homePoints, awayPoints, ...extra });

describe("replaySeasonResearch", () => {
  // Georgia (pool) beats Opponent 21-0 in week 1 with a 31-yard passing TD; Opponent's QB throws a
  // pick in week 2 against Texas (pool), which is credited to the Texas DST. A postseason-typed game
  // and an incomplete game are ignored, and a pool school with no games gets zero rows, not none.
  const games: CfbdGame[] = [
    game(1, 1, "Georgia", "Opponent", 21, 0),
    game(2, 2, "Texas", "Opponent", 10, 7),
    game(3, 3, "Georgia", "Texas", 0, 0, { completed: false }),
  ];
  const plays: Record<number, CfbdPlay[]> = {
    1: [{ id: 11, gameId: 1, offense: "Georgia", defense: "Opponent", yardsToGoal: 31, scoring: true, playType: "Passing Touchdown", playText: "G. Stockton pass complete to D. Bell for 31 yds for a TD" }],
    2: [{ id: 21, gameId: 2, offense: "Opponent", defense: "Texas", scoring: false, playType: "Pass Interception Return", playText: "O. Quarterback pass intercepted by T. Hill" }],
    3: [],
  };
  const stats: Record<number, CfbdPlayStat[]> = {
    1: [{ playId: 11, athleteId: 1, team: "Georgia", statType: "Passing Touchdown", stat: 1 } as CfbdPlayStat, { playId: 11, athleteId: 2, team: "Georgia", statType: "Reception", stat: 1 } as CfbdPlayStat],
    2: [],
    3: [],
  };
  const deps = {
    getGames: async () => games,
    getPlays: async (_season: number, week: number) => plays[week] ?? [],
    getPlayStats: async (_season: number, week: number) => stats[week] ?? [],
    getRosterForSchool: async (school: string) => school === "Georgia" ? [{ id: 1, position: "QB", firstName: "Gunner", lastName: "Stockton" }, { id: 2, position: "WR", firstName: "Dillon", lastName: "Bell" }] as never : [],
    rulesFor: rulesFor as never,
  };

  it("sums per school and position from the live-scoring model and writes a row for every unit", async () => {
    const result = await replaySeasonResearch({ season: 2026, schools: ["Georgia", "Texas", "Utah"], deps });
    expect(result.weeksReplayed).toEqual([1, 2]);
    expect(result.gamesReplayed).toBe(2);
    expect(result.rows).toHaveLength(18);
    const unit = (school: string, position: string) => result.rows.find(row => row.school_name === school && row.position === position)!;
    expect(unit("Georgia", "QB").official_points).toBeGreaterThan(0);
    expect(unit("Georgia", "WR").official_points).toBeGreaterThan(0);
    expect(unit("Georgia", "QB").event_counts).toEqual({ TOUCHDOWN: 1 });
    expect(unit("Georgia", "DST").event_counts).toEqual({ SHUTOUT: 1 });
    expect(unit("Georgia", "DST").official_points).toBeGreaterThan(0);
    expect(unit("Georgia", "QB").eligible_games).toBe(1);
    expect(unit("Texas", "DST").event_counts).toEqual({ DEFENSIVE_TURNOVER: 1 });
    expect(unit("Texas", "DST").eligible_games).toBe(1);
    expect(unit("Utah", "QB")).toMatchObject({ official_points: 0, eligible_games: 0, event_counts: {} });
    expect(unit("Georgia", "QB").source_note).toContain("Not the NCAA-audited ledger");
    expect(result.rows.every(row => row.season === 2026 && row.normalization_factor === 1 && row.normalized_points === row.official_points)).toBe(true);
  });

  it("never credits a school outside the requested pool", async () => {
    const result = await replaySeasonResearch({ season: 2026, schools: ["Texas"], deps });
    expect(result.rows.map(row => row.school_name).every(school => school === "Texas")).toBe(true);
    expect(result.gamesReplayed).toBe(1);
  });
});
