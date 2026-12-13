// League shape and calendar, from environment. The regular 36 Football league is the default,
// so a deployment with none of these set behaves exactly as before. A second deployment of the
// same code (the 12-owner College Football Playoff league, Dec 2026) sets them in Vercel.
//
// Every variable is VITE_-prefixed so one name serves both sides: Vite inlines VITE_* into the
// client bundle (import.meta.env) and the server reads the same names from process.env.
//
//   VITE_LEAGUE_SIZE            owners in the league; also programs per draft round (default 36)
//   VITE_DIVISION_COUNT         divisions created by "Initialize divisions" (default LEAGUE_SIZE / 6)
//   VITE_SEASON_TYPE            "regular" (default) or "postseason"; drives every CFBD schedule,
//                               plays and stats call and the gameday window
//   VITE_POSTSEASON_ROUND_DATES comma-separated round start dates (ET), e.g.
//                               2026-12-18,2026-12-30,2027-01-14,2027-01-25. CFBD files every
//                               postseason game as week 1, so a game's b36 week is the number of
//                               the latest round that started on or before its kickoff.
//   VITE_DRAFT_SCHOOL_POOL      comma-separated school names the draft may select from. Empty
//                               (default) means the whole FBS pool.
//   VITE_DRAFT_DAYS             semicolon-separated "YYYY-MM-DD:firstRound-lastRound" entries,
//                               e.g. "2026-12-13:1-6". Default: the inaugural Aug 24-26 schedule.
//   VITE_DRAFT_ORDER_DATE       first day (ET) the lottery order may be published. Default: the
//                               day before the first draft day.

type Env = Record<string, string | undefined>;
const env: Env = (() => {
  const fromProcess = typeof process !== "undefined" && process.env ? process.env : {};
  let fromVite: Env = {};
  try { fromVite = (import.meta as unknown as { env?: Env }).env ?? {}; } catch { fromVite = {}; }
  return { ...fromVite, ...fromProcess };
})();

const read = (name: string) => { const value = env[name]; return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined; };
const readInt = (name: string, fallback: number) => { const value = Number(read(name)); return Number.isInteger(value) && value > 0 ? value : fallback; };

export const LEAGUE_SIZE = readInt("VITE_LEAGUE_SIZE", 36);
export const DIVISION_COUNT = readInt("VITE_DIVISION_COUNT", Math.max(1, Math.round(LEAGUE_SIZE / 6)));
export const DRAFT_ROUND_COUNT = 6;
export const DRAFT_PICK_COUNT = LEAGUE_SIZE * DRAFT_ROUND_COUNT;
export const SEASON_TYPE: "regular" | "postseason" = read("VITE_SEASON_TYPE") === "postseason" ? "postseason" : "regular";
export const IS_POSTSEASON = SEASON_TYPE === "postseason";
export const POSTSEASON_ROUND_DATES: readonly string[] = (read("VITE_POSTSEASON_ROUND_DATES") ?? "").split(",").map(part => part.trim()).filter(part => /^\d{4}-\d{2}-\d{2}$/.test(part)).sort();
export const DRAFT_SCHOOL_POOL: readonly string[] = (read("VITE_DRAFT_SCHOOL_POOL") ?? "").split(",").map(part => part.trim()).filter(Boolean);

export type DraftDaySpec = { dateKey: string; rounds: readonly [number, number] };
const DEFAULT_DRAFT_DAYS: readonly DraftDaySpec[] = [
  { dateKey: "2026-08-24", rounds: [1, 2] },
  { dateKey: "2026-08-25", rounds: [3, 4] },
  { dateKey: "2026-08-26", rounds: [5, 6] },
];
export function parseDraftDays(value: string | undefined): readonly DraftDaySpec[] {
  if (!value) return DEFAULT_DRAFT_DAYS;
  const days = value.split(";").map(part => part.trim()).filter(Boolean).map(part => {
    const match = part.match(/^(\d{4}-\d{2}-\d{2}):(\d+)-(\d+)$/);
    if (!match) throw new Error(`VITE_DRAFT_DAYS entry "${part}" is not YYYY-MM-DD:first-last`);
    return { dateKey: match[1], rounds: [Number(match[2]), Number(match[3])] as const };
  });
  return days.length ? days : DEFAULT_DRAFT_DAYS;
}
export const DRAFT_DAYS: readonly DraftDaySpec[] = parseDraftDays(read("VITE_DRAFT_DAYS"));
export const RESEARCH_SEASON = readInt("VITE_RESEARCH_SEASON", 2025);
// Daily draft window in Eastern Time, as 24-hour whole hours. Open is inclusive, close is
// exclusive: the default 9 and 21 is 9:00 AM to 9:00 PM. VITE_DRAFT_OPEN_HOUR=15 runs 3:00 PM.
export const DRAFT_OPEN_HOUR = readInt("VITE_DRAFT_OPEN_HOUR", 9);
export const DRAFT_CLOSE_HOUR = readInt("VITE_DRAFT_CLOSE_HOUR", 21);
if (!(DRAFT_OPEN_HOUR >= 0 && DRAFT_OPEN_HOUR < DRAFT_CLOSE_HOUR && DRAFT_CLOSE_HOUR <= 24)) throw new Error(`VITE_DRAFT_OPEN_HOUR/VITE_DRAFT_CLOSE_HOUR must satisfy 0 <= open < close <= 24 (got ${DRAFT_OPEN_HOUR}, ${DRAFT_CLOSE_HOUR})`);
const hourLabel = (hour: number) => hour === 24 ? "12:00 AM" : `${hour % 12 === 0 ? 12 : hour % 12}:00 ${hour < 12 ? "AM" : "PM"}`;
export const DRAFT_OPEN_LABEL = hourLabel(DRAFT_OPEN_HOUR);
export const DRAFT_CLOSE_LABEL = hourLabel(DRAFT_CLOSE_HOUR);
// "9:00 AM to 9:00 PM" / "9:00 AM–9:00 PM" style strings for page copy.
export const DRAFT_WINDOW_LABEL = `${DRAFT_OPEN_LABEL} to ${DRAFT_CLOSE_LABEL}`;
export const DRAFT_WINDOW_SHORT_LABEL = `${DRAFT_OPEN_LABEL}–${DRAFT_CLOSE_LABEL}`;
export const SEASON_LABEL: string = read("VITE_SEASON_LABEL") ?? "Inaugural season";
export const OWNERS_PER_DIVISION = Math.ceil(LEAGUE_SIZE / DIVISION_COUNT);
export const SIBLING_LEAGUE_URL: string | undefined = read("VITE_SIBLING_LEAGUE_URL");
// Invitation-only league: registration is closed to the public. The Join page explains who is
// eligible, the nav drops "Join League", and submitRegistration is refused server-side. The
// playoff league sets VITE_INVITE_ONLY=true with a short VITE_INVITE_RULE sentence.
export const INVITE_ONLY = (read("VITE_INVITE_ONLY") ?? "").toLowerCase() === "true";
export const INVITE_RULE: string = read("VITE_INVITE_RULE") ?? "Spots are offered by invitation only.";
// Prize structure. "full" is the 36 Football structure (national, conference and position
// champions). "winner-take-all" pays the whole pot, LEAGUE_SIZE x VITE_ENTRY_FEE, to the overall
// standings leader; the playoff league uses it.
export const PRIZE_STRUCTURE: "full" | "winner-take-all" = read("VITE_PRIZE_STRUCTURE") === "winner-take-all" ? "winner-take-all" : "full";
export const ENTRY_FEE = readInt("VITE_ENTRY_FEE", 100);
export const PRIZE_POT = LEAGUE_SIZE * ENTRY_FEE;
// Pick clock. Whole seconds; default 600 (10 minutes). The b36_submit_serpentine_pick function in
// the database reads b36_draft_state.clock_seconds for the turn it opens, so set both to the
// same value for a deployment.
export const DRAFT_CLOCK_SECONDS = readInt("VITE_DRAFT_CLOCK_SECONDS", 600);
export const DRAFT_CLOCK_MS = DRAFT_CLOCK_SECONDS * 1000;
export const DRAFT_CLOCK_LABEL = DRAFT_CLOCK_SECONDS % 60 === 0 ? `${DRAFT_CLOCK_SECONDS / 60}-minute` : `${DRAFT_CLOCK_SECONDS}-second`;
// Public site address used in text messages (no trailing slash).
export const SITE_URL: string = (read("VITE_SITE_URL") ?? "https://36football.com").replace(/\/$/, "");
export const SITE_HOST = SITE_URL.replace(/^https?:\/\//, "");
export const SIBLING_LEAGUE_LABEL: string = read("VITE_SIBLING_LEAGUE_LABEL") ?? "Playoffs";
export const DRAFT_ORDER_DATE: string = read("VITE_DRAFT_ORDER_DATE") ?? previousDay(DRAFT_DAYS[0]!.dateKey);

function previousDay(dateKey: string) {
  const date = new Date(`${dateKey}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

// The b36 week a game belongs to in postseason mode: the number (1-based) of the latest configured
// round that started on or before the game's Eastern date. A game before the first round date is
// week 1 (a one-day scheduling slip should not create a week 0).
export function postseasonWeekForDate(easternDate: string, roundDates: readonly string[] = POSTSEASON_ROUND_DATES): number {
  if (!roundDates.length) return 1;
  let week = 1;
  roundDates.forEach((roundDate, index) => { if (roundDate <= easternDate) week = index + 1; });
  return week;
}

export function schoolIsInDraftPool(schoolName: string, pool: readonly string[] = DRAFT_SCHOOL_POOL, normalize: (value: string) => string = value => value.trim().toLowerCase()): boolean {
  if (!pool.length) return true;
  const wanted = normalize(schoolName);
  return pool.some(entry => normalize(entry) === wanted);
}
