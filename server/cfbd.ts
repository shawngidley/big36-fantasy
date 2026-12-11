import { SEASON_TYPE } from "../shared/league-config";
const CFBD_BASE_URL = "https://api.collegefootballdata.com";

function apiKey() {
  const key = process.env.CFBD_API_KEY;
  if (!key) throw new Error("CollegeFootballData API key is not configured.");
  return key;
}

// A global pace gate on actual outbound calls (cache hits skip this entirely). Bulk operations like
// the season-wide audit make dozens of roster/box-score calls in a tight loop; CFBD's per-minute
// limit was hit well before those loops finished, turning into a hard 429 that aborted the whole
// operation. A small minimum gap between real requests keeps volume under the limit without any
// call site needing to know about pacing.
let nextSlotAt = 0;
// Real outbound calls since this instance started (cache hits are not counted). runGamedayRefresh
// reads it before and after a tick to report what the tick actually cost against the monthly quota.
let outboundCallCount = 0;
export const cfbdOutboundCallCount = () => outboundCallCount;
async function paceOutboundCall() {
  outboundCallCount += 1;
  const wait = Math.max(0, nextSlotAt - Date.now());
  nextSlotAt = Math.max(Date.now(), nextSlotAt) + 650;
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
}

export async function cfbdGet<T>(path: string, query: Record<string, string | number | undefined> = {}): Promise<T> {
  await paceOutboundCall();
  const params = new URLSearchParams(Object.entries(query).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)]));
  const url = `${CFBD_BASE_URL}${path}${params.size ? `?${params}` : ""}`;
  const maxAttempts = 3;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await fetch(url, { headers: { Authorization: `Bearer ${apiKey()}`, Accept: "application/json" } });
      const text = await response.text();
      const payload = text ? JSON.parse(text) : null;
      if (!response.ok) {
        // 502/503/504 usually mean CFBD's servers are briefly overloaded (common during peak Saturday
        // traffic with many simultaneous live games); 429 means we've been rate-limited and need to
        // back off longer before retrying. Other errors (auth, bad request) won't be fixed by
        // retrying, so fail immediately instead of wasting time.
        if ([502, 503, 504].includes(response.status) && attempt < maxAttempts) { await new Promise(resolve => setTimeout(resolve, 300 * attempt)); continue; }
        if (response.status === 429 && attempt < maxAttempts) { await new Promise(resolve => setTimeout(resolve, 2500 * attempt)); continue; }
        throw new Error(payload?.message ?? `CollegeFootballData ${path} failed (${response.status}).`);
      }
      return payload as T;
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts && error instanceof TypeError) { await new Promise(resolve => setTimeout(resolve, 300 * attempt)); continue; }
      throw error;
    }
  }
  throw lastError;
}

// Many owners can have the site open at once, each polling for live updates. Without this cache,
// every one of those page views would trigger its own independent call to CollegeFootballData,
// quickly exceeding rate limits. This ensures the API is only actually hit once per TTL window,
// regardless of how many concurrent requests come in — everyone shares the same cached result.
const responseCache = new Map<string, { expiresAt: number; promise: Promise<unknown> }>();
function cachedCfbdGet<T>(path: string, query: Record<string, string | number | undefined>, ttlMs: number): Promise<T> {
  const cacheKey = `${path}?${new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString()}`;
  const cached = responseCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.promise as Promise<T>;
  const promise = cfbdGet<T>(path, query).catch(error => { responseCache.delete(cacheKey); throw error; });
  responseCache.set(cacheKey, { expiresAt: Date.now() + ttlMs, promise });
  return promise as Promise<T>;
}

export type CfbdTeam = { id: number; school: string; conference?: string | null; classification?: string | null };
export type CfbdGame = { id: number; season: number; week: number; seasonType: string; startDate: string; completed: boolean; homeTeam: string; awayTeam: string; homeClassification?: string | null; awayClassification?: string | null; homePoints?: number | null; awayPoints?: number | null };
export type CfbdPlay = { id: number | string; gameId: number; driveId?: string | null; playNumber?: number | null; offense: string; defense: string; offenseScore?: number | null; defenseScore?: number | null; scoringTeam?: string | null; yardsToGoal?: number | null; yardsGained?: number | null; scoring: boolean; playType?: string | null; playText?: string | null; period?: number | null; clock?: { minutes?: number; seconds?: number } | null };
export type CfbdPlayStat = { playId: number | string; athleteId: number; athleteName?: string | null; team: string; statType: string; stat: number | string; yardsToGoal?: number | null };
// The actual live /live/plays shape: one game object, with plays nested under each drive — not a flat
// array like /plays. There's no explicit "scoring" flag on a play here; it must be inferred from the
// score changing between plays.
export type CfbdLiveGamePlay = { id: string; homeScore: number; awayScore: number; period: number; clock: string; wallClock?: string; teamId: number; team: string; down?: number | null; distance?: number | null; yardsToGoal?: number | null; yardsGained?: number | null; playType?: string | null; playText?: string | null };
export type CfbdLiveDrive = { id: string; offense: string; defense: string; plays: CfbdLiveGamePlay[] };
export type CfbdLiveGame = { id: number; status?: string | null; period?: number | null; clock?: string | null; teams: Array<{ team: string; homeAway: "home" | "away"; points: number }>; drives: CfbdLiveDrive[] };
export type CfbdRosterAthlete = { id: number | string; firstName?: string | null; lastName?: string | null; position: string | null; team?: string | null; jersey?: number | string | null };
export type CfbdScoreboardGame = { id: number; status?: string | null; period?: number | null; clock?: string | null; homeTeam?: { name?: string | null; points?: number | string | null; lineScores?: Array<number | string> | null } | null; awayTeam?: { name?: string | null; points?: number | string | null; lineScores?: Array<number | string> | null } | null; week?: number | null; season?: number | null };

// getRegularSeasonGames keeps its name for its 20+ call sites; in a postseason deployment
// (VITE_SEASON_TYPE=postseason, see shared/league-config) it and the plays/stats calls fetch the
// postseason instead, so every caller follows the deployment without changes.
// CFBD's /info reports the authenticated account's tier and monthly call usage. The exact field
// names are not documented as a stable contract, so the raw payload is returned alongside a
// best-effort reading of "calls remaining" and "monthly limit" from the names CFBD has used.
// Cached 10 minutes: this is checked at the top of every cron tick, and one real call per 10
// minutes per instance is noise next to the plays/scoreboard traffic it protects.
export type CfbdUsage = { raw: unknown; remainingCalls: number | null; monthlyLimit: number | null; tier: string | number | null; fetchedAt: string };
export const CFBD_QUOTA_FLOOR = Number(process.env.CFBD_QUOTA_FLOOR ?? 2000);
export function readCfbdUsage(raw: unknown, fetchedAt = new Date().toISOString()): CfbdUsage {
  const record = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const pick = (...keys: string[]) => { for (const key of keys) { const value = record[key]; if (typeof value === "number" && Number.isFinite(value)) return value; if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value); } return null; };
  const monthlyLimit = pick("callLimit", "call_limit", "monthlyCallLimit", "monthly_call_limit", "limit", "monthlyLimit");
  const used = pick("callsUsed", "calls_used", "callCount", "call_count", "used");
  const remainingDirect = pick("remainingCalls", "remaining_calls", "callsRemaining", "calls_remaining", "remaining");
  const remainingCalls = remainingDirect ?? (monthlyLimit != null && used != null ? monthlyLimit - used : null);
  const tierValue = record.tier ?? record.patronLevel ?? record.patron_level ?? record.plan ?? null;
  return { raw, remainingCalls, monthlyLimit, tier: typeof tierValue === "string" || typeof tierValue === "number" ? tierValue : null, fetchedAt };
}
export const getCfbdUsage = async (): Promise<CfbdUsage> => readCfbdUsage(await cachedCfbdGet<unknown>("/info", {}, 10 * 60_000));

export const getFbsTeams = (year: number) => cachedCfbdGet<CfbdTeam[]>("/teams/fbs", { year }, 6 * 60 * 60_000);
export const getRegularSeasonGames = (year: number, seasonType: "regular" | "postseason" = SEASON_TYPE) => cachedCfbdGet<CfbdGame[]>("/games", { year, seasonType }, 10 * 60_000);
export const getLiveScoreboard = () => cachedCfbdGet<CfbdScoreboardGame[]>("/scoreboard", { classification: "fbs" }, 15_000);
// Plays are heavier for CFBD to serve and don't need to be as instantaneous as the live score —
// a longer cache window here meaningfully cuts call volume during high-traffic Saturday windows.
// Derive which team actually scored on each play from the running score, per game, in feed order.
// "offense" on kickoffs/punts is the KICKING team, so any return touchdown credited to play.offense
// goes to the wrong side; scoringTeam is convention-free and is what the K/DST paths prefer.
export function annotateScoringTeams(plays: CfbdPlay[]): CfbdPlay[] {
  const previousByGame = new Map<number, Map<string, number>>();
  return plays.map(play => {
    if (play.offenseScore == null || play.defenseScore == null) return play;
    const previous = previousByGame.get(play.gameId) ?? new Map<string, number>();
    const current = new Map<string, number>([[play.offense, Number(play.offenseScore)], [play.defense, Number(play.defenseScore)]]);
    let scoringTeam: string | null = null;
    for (const [team, score] of Array.from(current.entries())) if (score > (previous.get(team) ?? 0)) scoringTeam = team;
    previousByGame.set(play.gameId, current);
    return { ...play, scoringTeam };
  });
}
export const getWeekPlays = async (year: number, week: number, seasonType: "regular" | "postseason" = SEASON_TYPE) => annotateScoringTeams(await cachedCfbdGet<CfbdPlay[]>("/plays", { year, week, seasonType }, 45_000));
// The actual live, in-progress play feed — /plays only populates after a game finishes, per CFBD support.
// Returns one game object with plays nested under drives, not a flat array.
export const getLivePlays = (gameId: number) => cachedCfbdGet<CfbdLiveGame>("/live/plays", { gameId }, 15_000);
export const getWeekPlayStats = (year: number, week: number, seasonType: "regular" | "postseason" = SEASON_TYPE) => cachedCfbdGet<CfbdPlayStat[]>("/plays/stats", { year, week, seasonType }, 45_000);
// Rosters barely change during a season — a short cache here was the single biggest driver of
// API call volume (89% of total usage in practice). A day-long cache is still fully correct for
// our purposes (mapping players to positions) while cutting that volume by roughly 24x.
//
// ONE call for every team, not one per team. CFBD's /roster takes `team` as an OPTIONAL filter
// (confirmed against the official client docs), so a single `/roster?year=` returns the whole
// season's rosters. That matters because of paceOutboundCall above: every real outbound call is
// gated 650ms apart, globally, so "fetch rosters for N schools" costs N x 650ms of pure waiting no
// matter how parallel the callers are - Promise.all over them changes nothing. On a cold serverless
// instance (empty cache) a week-2 audit needed ~136 schools (68 games x 2 sides) = ~88s of gate
// alone, and the every-minute gameday loop's fan-out over 100+ drafted schools could not finish
// inside its own 45s budget either. With one all-teams call that whole cost is 650ms once per day
// per instance, and every per-team getRoster below is an in-memory filter over it.
// Fallback: if the all-teams payload has no rows for a team (a naming edge case, or an FCS opponent
// CFBD rosters differently), fall back to the exact per-team call this used to make - so the worst
// case for any single school is the old behavior, never a silently empty roster.
const normalizeTeamName = (value: string | null | undefined) => (value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
const getAllRosters = (year: number) => cachedCfbdGet<CfbdRosterAthlete[]>("/roster", { year }, 24 * 60 * 60_000);
const getRosterForTeamOnly = (team: string, year: number) => cachedCfbdGet<CfbdRosterAthlete[]>("/roster", { team, year }, 24 * 60 * 60_000);
export const getRoster = async (team: string, year: number): Promise<CfbdRosterAthlete[]> => {
  const all = await getAllRosters(year);
  const wanted = normalizeTeamName(team);
  const rows = all.filter(athlete => normalizeTeamName(athlete.team) === wanted);
  if (rows.length) return rows;
  return getRosterForTeamOnly(team, year);
};
// Game-level aggregated player stats - a different endpoint from /plays/stats (which is per-play).
// This might have a player's total fumbles for the whole game even when the play-level feed is
// missing the attribution for a specific play.
export type CfbdGamePlayerStatsGame = { id: number; teams: Array<{ team: string; categories: Array<{ name: string; types: Array<{ name: string; athletes: Array<{ id: string; name: string; stat: string }> }> }> }> };
export const getGamePlayerStats = (year: number, week: number, team?: string) => cachedCfbdGet<CfbdGamePlayerStatsGame[]>("/games/players", { year, week, seasonType: SEASON_TYPE, team }, 60_000);
