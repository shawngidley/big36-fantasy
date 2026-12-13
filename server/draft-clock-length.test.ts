import { afterEach, describe, expect, it, vi } from "vitest";

// The pick clock must come from VITE_DRAFT_CLOCK_SECONDS at every place a turn is opened or
// re-opened. Each test loads the module fresh under a 5-minute clock (the playoff setting) and
// checks the expires_at it writes; a literal 600_000 at any of these sites fails here.
const mocks = vi.hoisted(() => ({ supabaseRest: vi.fn(), notify: vi.fn(), syncFbsPoolAndSchedule: vi.fn() }));
vi.mock("./supabase", () => ({ q: { eq: (value: string | boolean) => `eq.${String(value)}`, isNull: "is.null", lt: (v: string) => `lt.${v}` }, supabaseRest: mocks.supabaseRest, supabaseRpc: vi.fn() }));
vi.mock("./draft-alerts", () => ({ notifyOwnerWhenUpcomingPickSafely: mocks.notify, sendOwnerDraftAlert: vi.fn(), sendBulkOwnerSms: vi.fn() }));
vi.mock("./gameday-refresh", () => ({ syncFbsPoolAndSchedule: mocks.syncFbsPoolAndSchedule, runGamedayRefresh: vi.fn(), ensureAutomationConfig: vi.fn() }));
vi.mock("./league-data", () => ({ getLeagueSnapshot: vi.fn(), getDraftLotterySchedule: vi.fn(), getOrClaimOwner: vi.fn(), getScoringRulesForEvent: vi.fn(), getAllDraftSlots: vi.fn(), getOwnerDraftBoard: vi.fn(), getDraftOwnerState: vi.fn(), getDraftSlotByGroup: vi.fn(), getPublicDraftLottery: vi.fn(), getScoreEvent: vi.fn(), getDraftResearchCatalog: vi.fn(), b36Positions: ["QB", "RB", "WR", "TE", "K", "DST"] }));

const adminContext = () => ({
  user: { id: 1, openId: "commissioner-open-id", name: "Commissioner", email: "c@example.com", loginMethod: "email", role: "admin", createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() },
  req: { protocol: "https", headers: {} },
  res: { clearCookie: vi.fn() },
}) as never;
const turnPatches = () => mocks.supabaseRest.mock.calls.filter(([table, options]) => table === "b36_draft_turns" && options?.method === "PATCH");

const FIVE_MINUTES = 300_000;
const now = new Date("2026-12-17T22:30:00.000Z"); // Thursday Dec 17, 5:30 PM ET, inside the playoff window

async function loadWithPlayoffClock() {
  vi.stubEnv("VITE_DRAFT_CLOCK_SECONDS", "300");
  vi.stubEnv("VITE_DRAFT_DAYS", "2026-12-17:1-6");
  vi.stubEnv("VITE_DRAFT_OPEN_HOUR", "17");
  vi.stubEnv("VITE_DRAFT_CLOSE_HOUR", "24");
  vi.stubEnv("VITE_LEAGUE_SIZE", "12");
  vi.resetModules();
}

describe("pick clock length at every site that opens a turn", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); vi.clearAllMocks(); });

  it("resolveExpiredActiveTurn opens the next turn with the configured clock", async () => {
    await loadWithPlayoffClock();
    const { resolveExpiredActiveTurn } = await import("./serpentine-draft");
    const turns = [
      { globalPick: 1, roundNumber: 1, ownerId: "a", status: "ACTIVE" as const, expiresAt: new Date(now.getTime() - 1000).toISOString() },
      { globalPick: 2, roundNumber: 1, ownerId: "b", status: "PENDING" as const },
    ];
    const next = resolveExpiredActiveTurn(turns as never, now).find(turn => turn.globalPick === 2)!;
    expect(next.status).toBe("ACTIVE");
    expect(new Date(next.expiresAt!).getTime() - now.getTime()).toBe(FIVE_MINUTES);
  });

  it("activateNextPendingTurn writes expires_at = now + the configured clock", async () => {
    await loadWithPlayoffClock();
    const { activateNextPendingTurn } = await import("./draft-clock");
    const { inauguralDraftWindow } = await import("../shared/draft-schedule");
    const pending = { id: "turn-2", global_pick: 2, round_number: 1, owner_id: "b", status: "PENDING", expires_at: null };
    mocks.supabaseRest.mockResolvedValueOnce([pending]).mockResolvedValueOnce([{ ...pending, status: "ACTIVE" }]).mockResolvedValue([]);
    const window = inauguralDraftWindow(now);
    expect(window.isOpen).toBe(true);
    const result = await activateNextPendingTurn(now, window);
    expect(result.nextPick).toBe(2);
    const patch = mocks.supabaseRest.mock.calls.find(([table, options]) => table === "b36_draft_turns" && options?.method === "PATCH");
    expect(patch).toBeTruthy();
    expect(new Date(patch![1].body.expires_at).getTime() - now.getTime()).toBe(FIVE_MINUTES);
  });

  it("startSerpentineDraft opens pick 1 with the configured clock", async () => {
    await loadWithPlayoffClock();
    vi.useFakeTimers({ now });
    try {
      const { appRouter } = await import("./routers");
      mocks.supabaseRest.mockResolvedValueOnce([{ id: "turn-1", round_number: 1 }]).mockResolvedValue([]);
      await appRouter.createCaller(adminContext()).league.admin.startSerpentineDraft();
      const [patch] = turnPatches();
      expect(patch).toBeTruthy();
      expect(patch![1].body.status).toBe("ACTIVE");
      expect(new Date(patch![1].body.expires_at).getTime() - now.getTime()).toBe(FIVE_MINUTES);
    } finally { vi.useRealTimers(); }
  });

  it("resuming from a pause gives the active turn a fresh configured clock", async () => {
    await loadWithPlayoffClock();
    vi.useFakeTimers({ now });
    try {
      const { appRouter } = await import("./routers");
      mocks.supabaseRest.mockResolvedValue([]);
      await appRouter.createCaller(adminContext()).league.admin.setDraftState({ status: "OPEN", activePosition: null } as never);
      const [patch] = turnPatches();
      expect(patch).toBeTruthy();
      expect(new Date(patch![1].body.expires_at).getTime() - now.getTime()).toBe(FIVE_MINUTES);
    } finally { vi.useRealTimers(); }
  });

  it("the serpentine pick function reads b36_draft_state.clock_seconds (documented in db/)", async () => {
    const fs = await import("node:fs");
    const sql = fs.readFileSync(new URL("../db/b36_submit_serpentine_pick.sql", import.meta.url), "utf8");
    expect(sql).toContain("clock_seconds from public.b36_draft_state");
    expect(sql).not.toContain("interval '10 minutes'");
  });
});
