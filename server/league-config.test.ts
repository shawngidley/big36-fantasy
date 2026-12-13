import { afterEach, describe, expect, it, vi } from "vitest";
import { parseDraftDays, postseasonWeekForDate, schoolIsInDraftPool } from "../shared/league-config";

// The same code runs the regular 36 Football league (nothing set) and the 12-owner College
// Football Playoff league (Dec 2026), which sets these in Vercel. The playoff values below are
// the real ones: 12 owners, bracket revealed Dec 6, first round Dec 18-19, quarterfinals Dec 30
// and Jan 1, semifinals Jan 14-15, final Jan 25.
const playoffRounds = ["2026-12-18", "2026-12-30", "2027-01-14", "2027-01-25"];
const playoffPool = ["Georgia", "Utah", "Notre Dame", "Wake Forest", "Texas", "Tennessee", "Miami", "BYU", "Indiana", "Texas Tech", "Iowa", "Boise State"];

describe("postseasonWeekForDate", () => {
  it("maps each playoff game date to its round, since CFBD files every postseason game as week 1", () => {
    expect(postseasonWeekForDate("2026-12-18", playoffRounds)).toBe(1); // Friday first-round game
    expect(postseasonWeekForDate("2026-12-19", playoffRounds)).toBe(1);
    expect(postseasonWeekForDate("2026-12-30", playoffRounds)).toBe(2); // Fiesta Bowl
    expect(postseasonWeekForDate("2027-01-01", playoffRounds)).toBe(2); // Cotton, Peach, Rose
    expect(postseasonWeekForDate("2027-01-14", playoffRounds)).toBe(3); // Orange
    expect(postseasonWeekForDate("2027-01-15", playoffRounds)).toBe(3); // Sugar
    expect(postseasonWeekForDate("2027-01-25", playoffRounds)).toBe(4); // Las Vegas
  });
  it("never produces week 0: a game before the first round date is week 1, and no round dates means week 1", () => {
    expect(postseasonWeekForDate("2026-12-17", playoffRounds)).toBe(1);
    expect(postseasonWeekForDate("2026-12-20", [])).toBe(1);
  });
});

describe("schoolIsInDraftPool", () => {
  it("allows everything when no pool is configured (the regular league) and only the listed schools otherwise", () => {
    expect(schoolIsInDraftPool("Ohio State", [])).toBe(true);
    expect(schoolIsInDraftPool("Ohio State", playoffPool)).toBe(false);
    expect(schoolIsInDraftPool("boise state", playoffPool)).toBe(true);
    expect(schoolIsInDraftPool(" Texas Tech ", playoffPool)).toBe(true);
  });
});

describe("parseDraftDays", () => {
  it("defaults to the inaugural three-day August schedule and reads a one-day playoff draft", () => {
    expect(parseDraftDays(undefined).map(day => `${day.dateKey}:${day.rounds[0]}-${day.rounds[1]}`)).toEqual(["2026-08-24:1-2", "2026-08-25:3-4", "2026-08-26:5-6"]);
    expect(parseDraftDays("2026-12-13:1-6")).toEqual([{ dateKey: "2026-12-13", rounds: [1, 6] }]);
    expect(parseDraftDays("2026-12-13:1-3; 2026-12-14:4-6")).toHaveLength(2);
    expect(() => parseDraftDays("Dec 13")).toThrow(/YYYY-MM-DD:first-last/);
  });
});

describe("league shape from the environment", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

  it("with nothing set: 36 programs, 6 divisions, regular season, three draft days, 216 picks", async () => {
    vi.resetModules();
    const config = await import("../shared/league-config");
    const schedule = await import("../shared/draft-schedule");
    expect([config.LEAGUE_SIZE, config.DIVISION_COUNT, config.SEASON_TYPE, config.DRAFT_PICK_COUNT, config.OWNERS_PER_DIVISION, config.SEASON_LABEL]).toEqual([36, 6, "regular", 216, 6, "Inaugural season"]);
    expect(schedule.inauguralDraftDays.map(day => day.pickRange)).toEqual([[1, 72], [73, 144], [145, 216]]);
    expect(schedule.inauguralDraftDays[0]).toMatchObject({ weekday: "Monday", dateLabel: "August 24, 2026" });
  });

  it("the playoff deployment: 12 programs, 1 division, postseason, one draft day of 72 picks, order published the day before", async () => {
    vi.stubEnv("VITE_LEAGUE_SIZE", "12");
    vi.stubEnv("VITE_SEASON_TYPE", "postseason");
    vi.stubEnv("VITE_DRAFT_DAYS", "2026-12-13:1-6");
    vi.stubEnv("VITE_POSTSEASON_ROUND_DATES", playoffRounds.join(","));
    vi.stubEnv("VITE_DRAFT_SCHOOL_POOL", playoffPool.join(", "));
    vi.stubEnv("VITE_DIVISION_COUNT", "1");
    vi.stubEnv("VITE_SEASON_LABEL", "2026 Playoff");
    vi.resetModules();
    const config = await import("../shared/league-config");
    const schedule = await import("../shared/draft-schedule");
    expect([config.DIVISION_COUNT, config.OWNERS_PER_DIVISION, config.SEASON_LABEL]).toEqual([1, 12, "2026 Playoff"]);
    const { buildSerpentineTurns } = await import("./serpentine-draft");
    const { reverseLotteryPositions } = await import("./draft-lottery");
    expect([config.LEAGUE_SIZE, config.SEASON_TYPE, config.DRAFT_PICK_COUNT, config.DRAFT_ORDER_DATE]).toEqual([12, "postseason", 72, "2026-12-12"]);
    expect(config.DRAFT_SCHOOL_POOL).toHaveLength(12);
    expect(schedule.inauguralDraftDays).toEqual([expect.objectContaining({ dayNumber: 1, weekday: "Sunday", dateLabel: "December 13, 2026", rounds: [1, 6], pickRange: [1, 72] })]);
    expect(() => schedule.assertInauguralDraftOrderCanBePublished(new Date("2026-12-11T20:00:00Z"))).toThrow(/Saturday, December 12, 2026/);
    expect(() => schedule.assertInauguralDraftOrderCanBePublished(new Date("2026-12-12T20:00:00Z"))).not.toThrow();
    expect(schedule.assertInauguralDraftWindow(new Date("2026-12-13T15:00:00Z")).rounds).toEqual([1, 6]);
    expect(() => schedule.assertInauguralDraftWindow(new Date("2026-12-14T15:00:00Z"))).toThrow(/open only Sunday, December 13, 2026/);
    const owners = Array.from({ length: 12 }, (_, index) => `owner-${index + 1}`);
    const turns = buildSerpentineTurns(owners);
    expect(turns).toHaveLength(72);
    expect(turns[11]).toMatchObject({ globalPick: 12, roundNumber: 1, ownerId: "owner-12" });
    expect(turns[12]).toMatchObject({ globalPick: 13, roundNumber: 2, ownerId: "owner-12" });
    expect(() => buildSerpentineTurns(owners.slice(0, 11))).toThrow(/exactly 12/);
    expect(reverseLotteryPositions(owners, 12)[0]).toEqual({ revealIndex: 1, draftPosition: 12, ownerId: "owner-12" });
  });

  it("eligibleGameIdsForSchool keeps a drafted school's games only for the deployment's season type (the playoff site scored nothing while it filtered on 'regular')", async () => {
    const games = [
      { id: 1, seasonType: "regular", homeTeam: "Texas", awayTeam: "Ohio State", week: 1, startDate: "2026-09-05T16:00:00Z", completed: true },
      { id: 2, seasonType: "postseason", homeTeam: "Texas", awayTeam: "Boise State", week: 1, startDate: "2026-12-19T20:30:00Z", completed: false },
    ] as never[];
    vi.resetModules();
    expect((await import("./live-scoring")).eligibleGameIdsForSchool(games, "Texas")).toEqual([1]);
    vi.stubEnv("VITE_SEASON_TYPE", "postseason");
    vi.resetModules();
    expect((await import("./live-scoring")).eligibleGameIdsForSchool(games, "Texas")).toEqual([2]);
  });

  it("the playoff deployment's loop: every postseason game maps to its round and the gameday window is always open", async () => {
    vi.stubEnv("VITE_SEASON_TYPE", "postseason");
    vi.stubEnv("VITE_POSTSEASON_ROUND_DATES", playoffRounds.join(","));
    vi.resetModules();
    const { resolveB36WeekNumber, isCollegeFootballGamedayWindow } = await import("./gameday-refresh");
    // CFBD: week 1 for all of these.
    expect(resolveB36WeekNumber({ week: 1, startDate: "2026-12-19T01:00:00.000Z" })).toBe(1); // Fri 8pm ET
    expect(resolveB36WeekNumber({ week: 1, startDate: "2027-01-02T01:00:00.000Z" })).toBe(2); // Jan 1, 8pm ET
    expect(resolveB36WeekNumber({ week: 1, startDate: "2027-01-16T00:30:00.000Z" })).toBe(3); // Sugar Bowl, Jan 15
    expect(resolveB36WeekNumber({ week: 1, startDate: "2027-01-26T00:30:00.000Z" })).toBe(4);
    expect(isCollegeFootballGamedayWindow(new Date("2026-12-23T15:00:00Z"))).toBe(true); // a Wednesday morning
  });

  it("the regular league's loop is untouched: week 0 split and the weekday window", async () => {
    vi.resetModules();
    const { resolveB36WeekNumber, isCollegeFootballGamedayWindow } = await import("./gameday-refresh");
    expect(resolveB36WeekNumber({ week: 1, startDate: "2026-08-29T16:00:00.000Z" })).toBe(0);
    expect(resolveB36WeekNumber({ week: 7, startDate: "2026-10-10T16:00:00.000Z" })).toBe(7);
    expect(isCollegeFootballGamedayWindow(new Date("2026-12-23T15:00:00Z"))).toBe(false);
  });

  it("the season type reaches the audit's schedule read and the games-played count, not only the CFBD calls", async () => {
    vi.stubEnv("VITE_SEASON_TYPE", "postseason");
    vi.resetModules();
    const config = await import("../shared/league-config");
    expect(config.SEASON_TYPE).toBe("postseason");
    // The three literals in server/routers/league.ts and server/league-data.ts now read SEASON_TYPE;
    // a grep guard keeps a future "regular" literal from sneaking back into a schedule filter.
    const fs = await import("node:fs");
    for (const file of ["server/routers/league.ts", "server/league-data.ts", "server/live-scoring.ts", "server/gameday-refresh.ts"]) {
      const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
      expect(source.match(/season_type[^\n]{0,40}"regular"|seasonType[^\n]{0,40}"regular"|eq\.regular/g) ?? []).toEqual([]);
    }
  });
});

describe("draft window hours", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });
  it("defaults to 9:00 AM to 9:00 PM Eastern", async () => {
    vi.resetModules();
    const config = await import("../shared/league-config");
    const schedule = await import("../shared/draft-schedule");
    expect(config.DRAFT_WINDOW_LABEL).toBe("9:00 AM to 9:00 PM");
    expect(config.DRAFT_WINDOW_SHORT_LABEL).toBe("9:00 AM–9:00 PM");
    // Inaugural day 1 (Aug 24, 2026): 8:59 AM ET is closed, 9:00 AM ET is open, 9:00 PM ET is closed.
    expect(schedule.inauguralDraftWindow(new Date("2026-08-24T12:59:00.000Z")).isOpen).toBe(false);
    expect(schedule.inauguralDraftWindow(new Date("2026-08-24T13:00:00.000Z")).isOpen).toBe(true);
    expect(schedule.inauguralDraftWindow(new Date("2026-08-25T01:00:00.000Z")).isOpen).toBe(false);
  });
  it("opens the playoff draft at 3:00 PM Eastern on Sunday Dec 13 when VITE_DRAFT_OPEN_HOUR=15", async () => {
    vi.stubEnv("VITE_DRAFT_DAYS", "2026-12-13:1-6");
    vi.stubEnv("VITE_DRAFT_OPEN_HOUR", "15");
    vi.stubEnv("VITE_LEAGUE_SIZE", "12");
    vi.resetModules();
    const config = await import("../shared/league-config");
    const schedule = await import("../shared/draft-schedule");
    expect(config.DRAFT_WINDOW_LABEL).toBe("3:00 PM to 9:00 PM");
    // 2:59 PM ET (19:59Z) closed, 3:00 PM ET open, 8:59 PM ET open, 9:00 PM ET closed.
    expect(schedule.inauguralDraftWindow(new Date("2026-12-13T19:59:00.000Z")).isOpen).toBe(false);
    expect(schedule.inauguralDraftWindow(new Date("2026-12-13T20:00:00.000Z")).isOpen).toBe(true);
    expect(schedule.inauguralDraftWindow(new Date("2026-12-14T01:59:00.000Z")).isOpen).toBe(true);
    expect(schedule.inauguralDraftWindow(new Date("2026-12-14T02:00:00.000Z")).isOpen).toBe(false);
    expect(() => schedule.assertInauguralDraftRoundIsOpen(1, new Date("2026-12-13T19:59:00.000Z"))).toThrow("from 3:00 PM to 9:00 PM Eastern Time");
    expect(() => schedule.assertInauguralDraftRoundIsOpen(6, new Date("2026-12-13T20:00:00.000Z"))).not.toThrow();
  });
  it("rejects an inverted window", async () => {
    vi.stubEnv("VITE_DRAFT_OPEN_HOUR", "21");
    vi.stubEnv("VITE_DRAFT_CLOSE_HOUR", "9");
    vi.resetModules();
    await expect(import("../shared/league-config")).rejects.toThrow("0 <= open < close <= 24");
  });
});

describe("draft board round lists", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });
  it("expands a day's first/last round pair into every round it covers", async () => {
    vi.resetModules();
    const { roundNumbersFor } = await import("../client/src/lib/draftPick");
    expect(roundNumbersFor([1, 2])).toEqual([1, 2]);
    expect(roundNumbersFor([3, 4])).toEqual([3, 4]);
    // The playoff's single day is rounds 1-6: six rounds, not "round 1 and round 6".
    expect(roundNumbersFor([1, 6])).toEqual([1, 2, 3, 4, 5, 6]);
    expect(roundNumbersFor([5, 5])).toEqual([5]);
  });
  it("sizes the full pick count from league size and round count for the playoff league", async () => {
    vi.stubEnv("VITE_LEAGUE_SIZE", "12");
    vi.resetModules();
    const config = await import("../shared/league-config");
    expect(config.DRAFT_PICK_COUNT).toBe(72);
  });
});

describe("pick clock", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });
  it("defaults to a 10-minute clock and the main site address", async () => {
    vi.resetModules();
    const config = await import("../shared/league-config");
    expect(config.DRAFT_CLOCK_MS).toBe(600_000);
    expect(config.DRAFT_CLOCK_LABEL).toBe("10-minute");
    expect(config.SITE_HOST).toBe("36football.com");
  });
  it("runs a 5-minute clock on the playoff site and points texts at its own address", async () => {
    vi.stubEnv("VITE_DRAFT_CLOCK_SECONDS", "300");
    vi.stubEnv("VITE_SITE_URL", "https://playoff.36football.com/");
    vi.resetModules();
    const config = await import("../shared/league-config");
    expect(config.DRAFT_CLOCK_MS).toBe(300_000);
    expect(config.DRAFT_CLOCK_LABEL).toBe("5-minute");
    expect(config.SITE_HOST).toBe("playoff.36football.com");
    const { activateNextPendingTurn } = await import("./draft-clock");
    expect(typeof activateNextPendingTurn).toBe("function");
  });
});
