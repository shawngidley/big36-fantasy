import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TrpcContext } from "./_core/context";

const mocks = vi.hoisted(() => ({
  getAllDraftSlots: vi.fn(),
  getOwnerDraftBoard: vi.fn(),
  getDraftOwnerState: vi.fn(),
  getDraftSlotByGroup: vi.fn(),
  getDraftLotterySchedule: vi.fn(),
  getLeagueSnapshot: vi.fn(),
  getPublicDraftLottery: vi.fn(),
  getOrClaimOwner: vi.fn(),
  getScoreEvent: vi.fn(),
  getScoringRulesForEvent: vi.fn(),
  supabaseRest: vi.fn(),
  supabaseRpc: vi.fn(),
}));

vi.mock("./league-data", () => ({
  getAllDraftSlots: mocks.getAllDraftSlots,
  getOwnerDraftBoard: mocks.getOwnerDraftBoard,
  getDraftOwnerState: mocks.getDraftOwnerState,
  getDraftSlotByGroup: mocks.getDraftSlotByGroup,
  getDraftLotterySchedule: mocks.getDraftLotterySchedule,
  getLeagueSnapshot: mocks.getLeagueSnapshot,
  getPublicDraftLottery: mocks.getPublicDraftLottery,
  getOrClaimOwner: mocks.getOrClaimOwner,
  getScoreEvent: mocks.getScoreEvent,
  getScoringRulesForEvent: mocks.getScoringRulesForEvent,
}));

vi.mock("./supabase", () => ({
  q: { eq: (value: string | boolean) => `eq.${String(value)}`, isNull: "is.null" },
  supabaseRest: mocks.supabaseRest,
  supabaseRpc: mocks.supabaseRpc,
}));

import { appRouter } from "./routers";
import { hashRegistrationPin } from "./registration";

function createContext(role: "admin" | "user", email = "owner@example.com"): TrpcContext {
  return {
    user: {
      id: 1,
      openId: "owner-open-id",
      name: "League Owner",
      email,
      loginMethod: "email",
      role,
      createdAt: new Date(),
      updatedAt: new Date(),
      lastSignedIn: new Date(),
    },
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: { clearCookie: vi.fn() } as unknown as TrpcContext["res"],
  };
}

function createCommissionerLoginContext() {
  const setCookies: Array<{ name: string; value: string; options: Record<string, unknown> }> = [];
  const ctx: TrpcContext = {
    user: null,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: {
      cookie: (name: string, value: string, options: Record<string, unknown>) => setCookies.push({ name, value, options }),
      clearCookie: vi.fn(),
    } as unknown as TrpcContext["res"],
  };
  return { ctx, setCookies };
}

describe("Big 36 owner draft procedures", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-24T13:00:00.000Z"));
    vi.clearAllMocks();
    mocks.getDraftLotterySchedule.mockResolvedValue({ scheduledFor: "2026-08-23T00:00:00.000Z", updatedAt: null });
    mocks.getLeagueSnapshot.mockResolvedValue({ owners: [], divisions: [], totals: { ownerCount: 0 } });
  });
  afterEach(() => vi.useRealTimers());

  it("allows an enrolled owner to submit their own normalized school-position selection", async () => {
    mocks.getOrClaimOwner.mockResolvedValue({ id: "owner-uuid", displayName: "League Owner", teamName: "Owner Team" });
    mocks.supabaseRest.mockResolvedValue([{ school_name: "Ohio State" }]);
    mocks.supabaseRpc.mockResolvedValue({ id: "slot-uuid", draft_position: 4 });
    const caller = appRouter.createCaller(createContext("user"));

    await expect(caller.league.submitMyPick({ position: "QB", schoolName: "  Ohio   State  " })).resolves.toEqual({ success: true, draftPosition: 4 });
    expect(mocks.supabaseRpc).toHaveBeenCalledWith("b36_submit_serpentine_pick", {
      p_owner_open_id: "owner-open-id",
      p_position: "QB",
      p_school_name: "Ohio State",
    });
  });

  it("blocks an account that has not been assigned to a Big 36 owner record", async () => {
    mocks.getOrClaimOwner.mockResolvedValue(null);
    const caller = appRouter.createCaller(createContext("user"));

    await expect(caller.league.submitMyPick({ position: "RB", schoolName: "Michigan" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.supabaseRpc).not.toHaveBeenCalled();
  });

  it("accepts a public program registration while hashing its PIN and normalizing private contact data", async () => {
    mocks.supabaseRpc.mockResolvedValueOnce("33333333-3333-4333-8333-333333333333");
    const caller = appRouter.createCaller(createContext("user"));

    await expect(caller.league.submitRegistration({ displayName: "Jordan Owner", teamName: "Lakewood College", nickname: "Night Owls", programIdentity: "Lakeside underdogs", inspiration: "Lakewood", primaryColor: "#B84A12", accentColor: "#17120E", brandingNotes: "Tough and traditional", rivalryPreference: "River City", email: "Jordan@Example.com", phone: "(555) 555-0182", pin: "482917", logoDataUrl: null })).resolves.toEqual({ success: true });
    expect(mocks.supabaseRest).not.toHaveBeenCalled();
    expect(mocks.supabaseRpc).toHaveBeenCalledWith("b36_submit_owner_registration", expect.objectContaining({ p_email: "jordan@example.com", p_phone_e164: "+15555550182", p_team_name: "Lakewood College", p_nickname: "Night Owls", p_primary_color: "#B84A12" }));
    const payload = mocks.supabaseRpc.mock.calls[0]?.[1] as { p_pin_hash: string };
    expect(payload.p_pin_hash).toMatch(/^scrypt\$/);
    expect(payload.p_pin_hash).not.toContain("482917");
  });

  it("issues a dedicated signed cookie for an authorized commissioner registration PIN and rejects unrelated emails", async () => {
    mocks.supabaseRest
      .mockResolvedValueOnce([{ id: "11111111-1111-4111-8111-111111111111", email: "janssenmatt25@gmail.com", pin_hash: hashRegistrationPin("482917") }])
      .mockResolvedValueOnce([]);
    const { ctx, setCookies } = createCommissionerLoginContext();
    const caller = appRouter.createCaller(ctx);

    await expect(caller.auth.commissionerLogin({ email: "JanssenMatt25@gmail.com", pin: "482917" })).resolves.toMatchObject({ success: true });
    expect(setCookies).toHaveLength(1);
    expect(setCookies[0]).toMatchObject({ name: "b36_commissioner_session", options: expect.objectContaining({ httpOnly: true, secure: true, sameSite: "none" }) });
    expect(setCookies[0]?.value).not.toContain("482917");

    await expect(caller.auth.commissionerLogin({ email: "owner@example.com", pin: "482917" })).rejects.toThrow("not recognized");
  });

  it("issues a persistent owner session only for an approved registration with an assigned program", async () => {
    mocks.supabaseRest
      .mockResolvedValueOnce([{ id: "22222222-2222-4222-8222-222222222222", email: "owner@example.com", pin_hash: hashRegistrationPin("482917"), status: "APPROVED", assigned_owner_id: "33333333-3333-4333-8333-333333333333" }])
      .mockResolvedValueOnce([]);
    const { ctx, setCookies } = createCommissionerLoginContext();
    const caller = appRouter.createCaller(ctx);

    await expect(caller.auth.ownerLogin({ email: "OWNER@example.com", pin: "482917" })).resolves.toMatchObject({ success: true });
    expect(setCookies).toHaveLength(1);
    expect(setCookies[0]).toMatchObject({ name: "b36_owner_session", options: expect.objectContaining({ httpOnly: true, secure: true, sameSite: "none", maxAge: 30 * 24 * 60 * 60 * 1000 }) });
    expect(setCookies[0]?.value).not.toContain("482917");

    mocks.supabaseRest.mockResolvedValueOnce([]);
    await expect(caller.auth.ownerLogin({ email: "pending@example.com", pin: "482917" })).rejects.toThrow("not recognized");
  });

  it("returns only the signed-in owner's approved program profile and saves its self-service settings", async () => {
    const registration = { id: "22222222-2222-4222-8222-222222222222", display_name: "League Owner", team_name: "Lakewood College", nickname: "Night Owls", program_identity: "Lakeside underdogs", inspiration: "Lakewood", primary_color: "#B84A12", accent_color: "#17120E", branding_notes: "Tough and traditional", rivalry_preference: "River City", email: "owner@example.com", phone_e164: "+5555550182", logo_key: null, logo_url: null, status: "APPROVED", assigned_owner_id: "33333333-3333-4333-8333-333333333333", review_note: null, created_at: "2026-08-01T00:00:00.000Z", reviewed_at: "2026-08-02T00:00:00.000Z", pin_hash: hashRegistrationPin("482917") };
    mocks.getLeagueSnapshot.mockResolvedValue({ owners: [{ id: registration.assigned_owner_id, teamName: registration.team_name }], divisions: [], totals: { ownerCount: 1 } });
    mocks.supabaseRest
      .mockResolvedValueOnce([{ ...registration }])
      .mockResolvedValueOnce([{ ...registration }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const caller = appRouter.createCaller(createContext("user"));

    await expect(caller.league.myProfile()).resolves.toMatchObject({ registration: { ownerId: registration.assigned_owner_id, teamName: "Lakewood College", phone: "+5555550182" } });
    await expect(caller.league.updateMyProfile({ displayName: "Jordan Owner", teamName: "Lakewood College", nickname: "Night Owls", programIdentity: "Lakeside underdogs", inspiration: "Lakewood", primaryColor: "#B84A12", accentColor: "#17120E", brandingNotes: "Tough and traditional", rivalryPreference: "River City", email: "owner@example.com", phone: "(555) 555-0182", currentPin: null, newPin: null, logoDataUrl: null })).resolves.toMatchObject({ success: true, emailChanged: false });
    expect(mocks.supabaseRest).toHaveBeenCalledWith("b36_owners", expect.objectContaining({ method: "PATCH", query: { id: "eq.33333333-3333-4333-8333-333333333333" }, body: expect.objectContaining({ display_name: "Jordan Owner", team_name: "Lakewood College" }) }));
    const ownerPatch = mocks.supabaseRest.mock.calls.find(call => call[0] === "b36_owners" && call[1]?.method === "PATCH");
    expect(ownerPatch?.[1]?.body).not.toHaveProperty("inspiration");
    expect(mocks.supabaseRest).toHaveBeenCalledWith("b36_audit_events", expect.objectContaining({ method: "POST", body: expect.objectContaining({ action: "OWNER_PROFILE_UPDATED", entity_id: registration.assigned_owner_id }) }));
  });

  it("rejects profile changes for an account without an approved assigned program", async () => {
    mocks.supabaseRest.mockResolvedValueOnce([]);
    const caller = appRouter.createCaller(createContext("user"));
    await expect(caller.league.myProfile()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("requires the existing PIN before an owner can set a new profile PIN", async () => {
    const registration = { id: "22222222-2222-4222-8222-222222222222", display_name: "League Owner", team_name: "Lakewood College", nickname: null, program_identity: null, inspiration: null, primary_color: null, accent_color: null, branding_notes: null, rivalry_preference: null, email: "owner@example.com", phone_e164: "+5555550182", logo_key: null, logo_url: null, status: "APPROVED", assigned_owner_id: "33333333-3333-4333-8333-333333333333", review_note: null, created_at: "2026-08-01T00:00:00.000Z", reviewed_at: "2026-08-02T00:00:00.000Z", pin_hash: hashRegistrationPin("482917") };
    mocks.supabaseRest.mockResolvedValueOnce([registration]);
    const caller = appRouter.createCaller(createContext("user"));

    await expect(caller.league.updateMyProfile({ displayName: "League Owner", teamName: "Lakewood College", nickname: null, programIdentity: null, inspiration: null, primaryColor: null, accentColor: null, brandingNotes: null, rivalryPreference: null, email: "owner@example.com", phone: "(555) 555-0182", currentPin: "1111", newPin: "482918", logoDataUrl: null })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("current PIN") });
    expect(mocks.getLeagueSnapshot).not.toHaveBeenCalled();
  });

  it("changes an owner's unique sign-in email only after current-PIN verification and renews the owner session", async () => {
    const registration = { id: "22222222-2222-4222-8222-222222222222", display_name: "League Owner", team_name: "Lakewood College", nickname: null, program_identity: null, inspiration: null, primary_color: null, accent_color: null, branding_notes: null, rivalry_preference: null, email: "owner@example.com", phone_e164: "+5555550182", logo_key: null, logo_url: null, status: "APPROVED", assigned_owner_id: "33333333-3333-4333-8333-333333333333", review_note: null, created_at: "2026-08-01T00:00:00.000Z", reviewed_at: "2026-08-02T00:00:00.000Z", pin_hash: hashRegistrationPin("482917") };
    mocks.getLeagueSnapshot.mockResolvedValue({ owners: [{ id: registration.assigned_owner_id, teamName: registration.team_name }], divisions: [], totals: { ownerCount: 1 } });
    mocks.supabaseRest
      .mockResolvedValueOnce([registration])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const ctx = createContext("user");
    const setCookie = vi.fn();
    (ctx.res as unknown as { cookie: typeof setCookie }).cookie = setCookie;
    const caller = appRouter.createCaller(ctx);

    await expect(caller.league.updateMyProfile({ displayName: "League Owner", teamName: "Lakewood College", nickname: null, programIdentity: null, inspiration: null, primaryColor: null, accentColor: null, brandingNotes: null, rivalryPreference: null, email: "new-owner@example.com", phone: "(216) 647-5877", currentPin: "482917", newPin: null, logoDataUrl: null })).resolves.toMatchObject({ success: true, emailChanged: true, expiresAt: expect.any(String) });
    expect(mocks.supabaseRest).toHaveBeenCalledWith("b36_owner_sessions", expect.objectContaining({ method: "PATCH", query: expect.objectContaining({ registration_id: "eq.22222222-2222-4222-8222-222222222222", revoked_at: "is.null" }) }));
    expect(setCookie).toHaveBeenCalledWith("b36_owner_session", expect.any(String), expect.objectContaining({ httpOnly: true, maxAge: 30 * 24 * 60 * 60 * 1000 }));
  });

  it("shows a signed-in owner's filtered available-unit board and appends an eligible unit to that owner's private queue", async () => {
    const owner = { id: "33333333-3333-4333-8333-333333333333", displayName: "League Owner", teamName: "Lakewood College" };
    const board = { draftedPositions: [], queue: [], availableUnits: [{ schoolName: "Ohio State", position: "QB", normalizedPoints: 244, officialPoints: 244, eligibleGames: 12, sourceNote: "Certified", isQueued: false, canQueue: true }] };
    mocks.getOrClaimOwner.mockResolvedValue(owner);
    mocks.getOwnerDraftBoard.mockResolvedValue(board);
    mocks.supabaseRest.mockResolvedValue([]);
    mocks.supabaseRest.mockResolvedValueOnce([{ id: "44444444-4444-4444-8444-444444444444" }]);
    const caller = appRouter.createCaller(createContext("user"));

    await expect(caller.league.myDraftBoard({ position: "QB" })).resolves.toEqual(board);
    await expect(caller.league.addMyDraftQueueEntry({ schoolName: "Ohio State", position: "QB" })).resolves.toEqual({ success: true });
    expect(mocks.supabaseRest).toHaveBeenCalledWith("b36_draft_queue_entries", expect.objectContaining({ method: "POST", body: { owner_id: owner.id, school_name: "Ohio State", position: "QB", priority: 1 } }));
    expect(mocks.supabaseRest).toHaveBeenCalledWith("b36_audit_events", expect.objectContaining({ method: "POST", body: expect.objectContaining({ action: "OWNER_DRAFT_QUEUE_ADDED", entity_type: "b36_draft_queue_entries", entity_id: "44444444-4444-4444-8444-444444444444" }) }));
  });

  it("refuses a duplicate, unavailable, or cross-owner draft-queue action", async () => {
    mocks.getOrClaimOwner.mockResolvedValue({ id: "33333333-3333-4333-8333-333333333333", displayName: "League Owner", teamName: "Lakewood College" });
    mocks.getOwnerDraftBoard.mockResolvedValue({ draftedPositions: [], queue: [{ id: "11111111-1111-4111-8111-111111111111", priority: 1 }], availableUnits: [{ schoolName: "Ohio State", position: "QB", isQueued: true, canQueue: true }] });
    const caller = appRouter.createCaller(createContext("user"));

    await expect(caller.league.addMyDraftQueueEntry({ schoolName: "Ohio State", position: "QB" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("already") });
    mocks.supabaseRest.mockResolvedValueOnce([]);
    await expect(caller.league.removeMyDraftQueueEntry({ entryId: "11111111-1111-4111-8111-111111111111" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("not available") });
    expect(mocks.supabaseRest).not.toHaveBeenCalledWith("b36_draft_queue_entries", expect.objectContaining({ method: "DELETE" }));
  });

  it("keeps private registration review commissioner-only", async () => {
    const ownerCaller = appRouter.createCaller(createContext("user"));
    await expect(ownerCaller.league.admin.ownerRegistrations()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.supabaseRest).not.toHaveBeenCalled();
  });

  it("starts an auditable locked 36-program lottery without placing the private order in the audit detail", async () => {
    vi.setSystemTime(new Date("2026-08-23T16:00:00.000Z"));
    const owners = Array.from({ length: 36 }, (_, index) => ({ id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`, teamName: `Team ${index + 1}`, displayName: `Owner ${index + 1}`, nickname: null, logoUrl: null }));
    mocks.getLeagueSnapshot.mockResolvedValue({ owners, divisions: [], totals: { ownerCount: 36, draftPickCount: 0 } });
    mocks.supabaseRest
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "11111111-1111-4111-8111-111111111111" }])
      .mockResolvedValueOnce([]);
    const caller = appRouter.createCaller(createContext("admin"));

    await expect(caller.league.admin.startDraftLottery()).resolves.toEqual({ success: true, lotteryId: "11111111-1111-4111-8111-111111111111" });
    expect(mocks.supabaseRest).toHaveBeenCalledWith("b36_draft_lotteries", expect.objectContaining({ method: "POST", body: expect.objectContaining({ status: "RUNNING", reveal_interval_seconds: 20, revealed_count: 0, owner_order: expect.arrayContaining(owners.map(owner => owner.id)) }) }));
    const audit = mocks.supabaseRest.mock.calls.find(call => call[0] === "b36_audit_events");
    expect(audit?.[1]?.body).toMatchObject({ action: "DRAFT_LOTTERY_STARTED", detail: { reveal_interval_seconds: 20 } });
    expect(audit?.[1]?.body.detail).not.toHaveProperty("owner_order");
  });

  it("grants commissioner review access to the configured Matt Janssen email without changing other owner access", async () => {
    mocks.supabaseRest.mockResolvedValue([]);
    const mattCaller = appRouter.createCaller(createContext("user", "janssenmatt25@gmail.com"));
    await expect(mattCaller.league.admin.ownerRegistrations()).resolves.toEqual([]);
    expect(mocks.supabaseRest).toHaveBeenCalledWith("b36_owner_registrations", expect.any(Object));
  });

  it("keeps the root registration landing open until all 36 registrations are approved", async () => {
    const caller = appRouter.createCaller(createContext("user"));
    mocks.supabaseRpc.mockResolvedValueOnce({ approvedCount: 35, capacity: 36, registrationOpen: true });
    await expect(caller.league.registrationLanding()).resolves.toEqual({ approvedCount: 35, capacity: 36, registrationOpen: true });

    mocks.supabaseRpc.mockResolvedValueOnce({ approvedCount: 36, capacity: 36, registrationOpen: false });
    await expect(caller.league.registrationLanding()).resolves.toEqual({ approvedCount: 36, capacity: 36, registrationOpen: false });
    expect(mocks.supabaseRpc).toHaveBeenLastCalledWith("b36_registration_landing_status", {});
  });

  it("persists exact offsetting reversals for positive scores and negative turnovers", async () => {
    const caller = appRouter.createCaller(createContext("admin"));
    const touchdownId = "11111111-1111-4111-8111-111111111111";
    const turnoverId = "22222222-2222-4222-8222-222222222222";
    mocks.getScoreEvent
      .mockResolvedValueOnce({ id: touchdownId, week_id: "week-1", draft_slot_id: "slot-1", event_type: "TOUCHDOWN", stat_value: 1, computed_points: 10, yard_distance: 42 })
      .mockResolvedValueOnce({ id: turnoverId, week_id: "week-1", draft_slot_id: "slot-1", event_type: "INTERCEPTION_THROWN", stat_value: 1, computed_points: -3, yard_distance: null });
    mocks.supabaseRest.mockResolvedValue([]);

    await expect(caller.league.admin.reverseScoreEvent({ eventId: touchdownId, reason: "Provider removed touchdown" })).resolves.toEqual({ success: true });
    await expect(caller.league.admin.reverseScoreEvent({ eventId: turnoverId, reason: "Provider removed interception" })).resolves.toEqual({ success: true });

    expect(mocks.supabaseRest).toHaveBeenNthCalledWith(1, "b36_scoring_events", expect.objectContaining({ method: "POST", body: expect.objectContaining({ correction_of_event_id: touchdownId, stat_value: "-1", computed_points: "-10", audit_action: "REVERSAL" }) }));
    expect(mocks.supabaseRest).toHaveBeenNthCalledWith(2, "b36_scoring_events", expect.objectContaining({ method: "POST", body: expect.objectContaining({ correction_of_event_id: turnoverId, stat_value: "-1", computed_points: "3", audit_action: "REVERSAL" }) }));
  });

  it("allows only the commissioner to open a position round", async () => {
    mocks.supabaseRest.mockResolvedValue([]);
    const ownerCaller = appRouter.createCaller(createContext("user"));
    await expect(ownerCaller.league.admin.setDraftState({ status: "OPEN", activePosition: "WR" })).rejects.toMatchObject({ code: "FORBIDDEN" });

    const adminCaller = appRouter.createCaller(createContext("admin"));
    await expect(adminCaller.league.admin.setDraftState({ status: "OPEN", activePosition: "WR" })).resolves.toEqual({ success: true });
    expect(mocks.supabaseRest).toHaveBeenCalledWith("b36_draft_state", expect.objectContaining({ method: "PATCH", body: expect.objectContaining({ status: "OPEN", active_position: "WR" }) }));
  });

  it("gives the active turn a fresh 10-minute clock when the draft resumes to OPEN, so paused time doesn't count against the owner", async () => {
    mocks.supabaseRest.mockResolvedValue([]);
    const adminCaller = appRouter.createCaller(createContext("admin"));

    await adminCaller.league.admin.setDraftState({ status: "OPEN", activePosition: null });

    expect(mocks.supabaseRest).toHaveBeenCalledWith("b36_draft_turns", expect.objectContaining({ method: "PATCH", query: { status: "eq.ACTIVE" }, body: expect.objectContaining({ expires_at: expect.any(String), opened_at: expect.any(String) }) }));
  });

  it("does not touch turn clocks when pausing the draft", async () => {
    mocks.supabaseRest.mockResolvedValue([]);
    const adminCaller = appRouter.createCaller(createContext("admin"));

    await adminCaller.league.admin.setDraftState({ status: "PAUSED", activePosition: null });

    expect(mocks.supabaseRest).not.toHaveBeenCalledWith("b36_draft_turns", expect.anything());
  });

  it("clears a pick made in error, freeing the school and giving the owner a usable skipped turn", async () => {
    mocks.supabaseRest.mockReset();
    mocks.supabaseRest
      .mockResolvedValueOnce([{ id: "turn-2", status: "PICKED", draft_slot_id: "slot-2", owner_id: "owner-2" }]) // turn lookup
      .mockResolvedValueOnce([{ id: "slot-2", school_name: "Alabama", position: "QB" }]) // slot lookup
      .mockResolvedValueOnce([]) // slot PATCH clearing school_name
      .mockResolvedValueOnce([]); // turn PATCH back to SKIPPED
    const caller = appRouter.createCaller(createContext("admin"));

    await expect(caller.league.admin.clearDraftPick({ globalPick: 2 })).resolves.toEqual({ success: true, clearedSchool: "Alabama", position: "QB" });
    expect(mocks.supabaseRest).toHaveBeenCalledWith("b36_draft_slots", expect.objectContaining({ method: "PATCH", query: { id: "eq.slot-2" }, body: { school_name: null, selected_at: null, selected_by_open_id: null } }));
    expect(mocks.supabaseRest).toHaveBeenCalledWith("b36_draft_turns", expect.objectContaining({ method: "PATCH", query: { id: "eq.turn-2" }, body: expect.objectContaining({ status: "SKIPPED", picked_at: null, draft_slot_id: null }) }));
  });

  it("refuses to clear a pick that was never made", async () => {
    mocks.supabaseRest.mockReset();
    mocks.supabaseRest.mockResolvedValueOnce([{ id: "turn-5", status: "PENDING", draft_slot_id: null, owner_id: "owner-5" }]);
    const caller = appRouter.createCaller(createContext("admin"));

    await expect(caller.league.admin.clearDraftPick({ globalPick: 5 })).rejects.toThrow("has not been made yet");
  });

  it("clears a selection directly by owner and position, bypassing turn lookup entirely", async () => {
    mocks.supabaseRest.mockReset();
    const ownerId = "11111111-1111-4111-8111-111111111111";
    mocks.getAllDraftSlots.mockResolvedValue([{ id: "slot-def", owner_id: ownerId, position: "DST", draft_position: 5, school_name: "South Carolina" }]);
    mocks.supabaseRest
      .mockResolvedValueOnce([]) // slot PATCH clearing school_name
      .mockResolvedValueOnce([]) // linked turns lookup (none found — orphaned slot)
      .mockResolvedValueOnce([]); // audit event POST
    const caller = appRouter.createCaller(createContext("admin"));

    await expect(caller.league.admin.clearOwnerPositionSlot({ ownerId, position: "DST" })).resolves.toEqual({ success: true, clearedSchool: "South Carolina" });
    expect(mocks.supabaseRest).toHaveBeenCalledWith("b36_draft_slots", expect.objectContaining({ method: "PATCH", query: { id: "eq.slot-def" }, body: { school_name: null, selected_at: null, selected_by_open_id: null } }));
  });

  it("refuses to clear a position that was never drafted", async () => {
    mocks.supabaseRest.mockReset();
    const ownerId = "11111111-1111-4111-8111-111111111111";
    mocks.getAllDraftSlots.mockResolvedValue([{ id: "slot-def", owner_id: ownerId, position: "DST", draft_position: 5, school_name: null }]);
    const caller = appRouter.createCaller(createContext("admin"));

    await expect(caller.league.admin.clearOwnerPositionSlot({ ownerId, position: "DST" })).rejects.toThrow("nothing to clear");
  });

  it("allows the commissioner to record an explicit draft override for an assigned slot", async () => {
    const ownerId = "11111111-1111-4111-8111-111111111111";
    mocks.getAllDraftSlots.mockResolvedValue([{ id: "22222222-2222-4222-8222-222222222222", owner_id: ownerId, position: "TE", draft_position: 8, school_name: null }]);
    mocks.supabaseRest.mockResolvedValue([]);
    const caller = appRouter.createCaller(createContext("admin"));

    await expect(caller.league.admin.recordDraftPick({ ownerId, position: "TE", schoolName: "  Texas  " })).resolves.toEqual({ success: true, draftPosition: 8 });
    expect(mocks.supabaseRest).toHaveBeenCalledWith("b36_draft_slots", expect.objectContaining({ method: "PATCH", body: expect.objectContaining({ school_name: "Texas", selected_by_open_id: "owner-open-id" }) }));
    expect(mocks.supabaseRest).toHaveBeenCalledWith("b36_draft_queue_entries", expect.objectContaining({ method: "DELETE", query: { owner_id: "eq.11111111-1111-4111-8111-111111111111", position: "eq.TE" } }));
  });

  it("resolves the exact specified pick when the owner has multiple skipped turns, instead of an arbitrary one", async () => {
    mocks.supabaseRest.mockReset();
    const ownerId = "11111111-1111-4111-8111-111111111111";
    mocks.getAllDraftSlots.mockResolvedValue([{ id: "slot-def", owner_id: ownerId, position: "DST", draft_position: 5, school_name: null }]);
    mocks.supabaseRest
      .mockResolvedValueOnce([]) // slot PATCH
      .mockResolvedValueOnce([]) // queue entry DELETE
      .mockResolvedValueOnce([{ id: "turn-140", status: "SKIPPED", global_pick: 140, owner_id: ownerId }]) // specific turn lookup by globalPick
      .mockResolvedValueOnce([]); // turn PATCH to PICKED
    const caller = appRouter.createCaller(createContext("admin"));

    await expect(caller.league.admin.recordDraftPick({ ownerId, position: "DST", schoolName: "South Carolina", globalPick: 140 })).resolves.toEqual({ success: true, draftPosition: 5 });
    expect(mocks.supabaseRest).toHaveBeenCalledWith("b36_draft_turns", expect.objectContaining({ query: { select: "id,status,global_pick,owner_id", global_pick: "eq.140", limit: "1" } }));
    expect(mocks.supabaseRest).toHaveBeenCalledWith("b36_draft_turns", expect.objectContaining({ method: "PATCH", query: { id: "eq.turn-140" }, body: expect.objectContaining({ status: "PICKED", draft_slot_id: "slot-def" }) }));
  });

  it("refuses to resolve a specified pick that belongs to a different owner", async () => {
    mocks.supabaseRest.mockReset();
    const ownerId = "11111111-1111-4111-8111-111111111111";
    mocks.getAllDraftSlots.mockResolvedValue([{ id: "slot-def", owner_id: ownerId, position: "DST", draft_position: 5, school_name: null }]);
    mocks.supabaseRest
      .mockResolvedValueOnce([]) // slot PATCH
      .mockResolvedValueOnce([]) // queue entry DELETE
      .mockResolvedValueOnce([{ id: "turn-140", status: "SKIPPED", global_pick: 140, owner_id: "someone-else" }]);
    const caller = appRouter.createCaller(createContext("admin"));

    await expect(caller.league.admin.recordDraftPick({ ownerId, position: "DST", schoolName: "South Carolina", globalPick: 140 })).rejects.toThrow("does not belong to this owner");
  });

  it("resolves a skipped turn as PICKED when the commissioner records an override for it, without advancing anyone's clock", async () => {
    mocks.supabaseRest.mockReset();
    const ownerId = "11111111-1111-4111-8111-111111111111";
    mocks.getAllDraftSlots.mockResolvedValue([{ id: "22222222-2222-4222-8222-222222222222", owner_id: ownerId, position: "QB", draft_position: 1, school_name: null }]);
    mocks.supabaseRest
      .mockResolvedValueOnce([]) // slot PATCH
      .mockResolvedValueOnce([]) // queue entry DELETE
      .mockResolvedValueOnce([{ id: "turn-skipped", status: "SKIPPED", global_pick: 1 }]) // owner turns lookup
      .mockResolvedValueOnce([]); // turn PATCH to PICKED
    const caller = appRouter.createCaller(createContext("admin"));

    await expect(caller.league.admin.recordDraftPick({ ownerId, position: "QB", schoolName: "Oregon" })).resolves.toEqual({ success: true, draftPosition: 1 });
    expect(mocks.supabaseRest).toHaveBeenCalledWith("b36_draft_turns", expect.objectContaining({ method: "PATCH", query: { id: "eq.turn-skipped" }, body: expect.objectContaining({ status: "PICKED", draft_slot_id: "22222222-2222-4222-8222-222222222222" }) }));
    expect(mocks.supabaseRest).not.toHaveBeenCalledWith("b36_draft_turns", expect.objectContaining({ body: expect.objectContaining({ status: "ACTIVE" }) }));
  });

  it("resolves an owner's active turn and advances the next pending turn when the commissioner records the pick", async () => {
    mocks.supabaseRest.mockReset();
    const ownerId = "11111111-1111-4111-8111-111111111111";
    mocks.getAllDraftSlots.mockResolvedValue([{ id: "slot-1", owner_id: ownerId, position: "QB", draft_position: 2, school_name: null }]);
    mocks.supabaseRest
      .mockResolvedValueOnce([]) // slot PATCH
      .mockResolvedValueOnce([]) // queue entry DELETE
      .mockResolvedValueOnce([{ id: "turn-active", status: "ACTIVE", global_pick: 2 }]) // owner turns lookup
      .mockResolvedValueOnce([]) // turn PATCH to PICKED
      .mockResolvedValueOnce([{ id: "turn-next", global_pick: 3 }]) // next pending lookup
      .mockResolvedValueOnce([]); // next turn PATCH to ACTIVE
    const caller = appRouter.createCaller(createContext("admin"));

    await expect(caller.league.admin.recordDraftPick({ ownerId, position: "QB", schoolName: "Oregon" })).resolves.toEqual({ success: true, draftPosition: 2 });
    expect(mocks.supabaseRest).toHaveBeenCalledWith("b36_draft_turns", expect.objectContaining({ method: "PATCH", query: { id: "eq.turn-active" }, body: expect.objectContaining({ status: "PICKED" }) }));
    expect(mocks.supabaseRest).toHaveBeenCalledWith("b36_draft_turns", expect.objectContaining({ method: "PATCH", query: { id: "eq.turn-next", status: "eq.PENDING" }, body: expect.objectContaining({ status: "ACTIVE" }) }));
  });

  it("blocks a seventh owner from being placed into a six-owner division", async () => {
    const divisionId = "11111111-1111-4111-8111-111111111111";
    mocks.getLeagueSnapshot.mockResolvedValue({
      owners: [],
      divisions: [{ id: divisionId, owners: Array.from({ length: 6 }, (_, index) => ({ id: `owner-${index}` })) }],
      totals: { ownerCount: 6 },
    });
    const caller = appRouter.createCaller(createContext("admin"));

    await expect(caller.league.admin.upsertOwner({ displayName: "Seventh Owner", teamName: "Seventh Team", email: "seventh@example.com", divisionId })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("6 owners") });
    expect(mocks.supabaseRest).not.toHaveBeenCalled();
  });

  it("in a 12-owner, one-division league the cap is 12 per division and 12 in the league (the playoff site: approvals 7 to 12 were refused by the old six-per-division literal)", async () => {
    vi.stubEnv("VITE_LEAGUE_SIZE", "12");
    vi.stubEnv("VITE_DIVISION_COUNT", "1");
    vi.resetModules();
    try {
      const { appRouter: playoffRouter } = await import("./routers");
      const divisionId = "11111111-1111-4111-8111-111111111111";
      const eleven = Array.from({ length: 11 }, (_, index) => ({ id: `owner-${index}`, divisionId }));
      mocks.getLeagueSnapshot.mockResolvedValue({ owners: eleven, divisions: [{ id: divisionId, owners: eleven }], totals: { ownerCount: 11 } });
      mocks.supabaseRest.mockResolvedValue([]);
      const caller = playoffRouter.createCaller(createContext("admin"));
      await expect(caller.league.admin.upsertOwner({ displayName: "Twelfth Owner", teamName: "Twelfth Team", email: "twelfth@example.com", divisionId })).resolves.toEqual({ success: true });
      const twelve = [...eleven, { id: "owner-11", divisionId }];
      mocks.getLeagueSnapshot.mockResolvedValue({ owners: twelve, divisions: [{ id: divisionId, owners: twelve }], totals: { ownerCount: 12 } });
      mocks.supabaseRest.mockClear();
      await expect(caller.league.admin.upsertOwner({ displayName: "Thirteenth", teamName: "Thirteenth Team", email: "x@example.com", divisionId })).rejects.toMatchObject({ message: expect.stringContaining("12 owners") });
      expect(mocks.supabaseRest).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("refuses public registration on an invitation-only league (the playoff site) without touching the database", async () => {
    vi.stubEnv("VITE_INVITE_ONLY", "true");
    vi.stubEnv("VITE_INVITE_RULE", "The top 12 owners from the regular season are invited.");
    vi.resetModules();
    try {
      const { appRouter: playoffRouter } = await import("./routers");
      const caller = playoffRouter.createCaller(createContext("user"));
      await expect(caller.league.submitRegistration({ displayName: "Jordan Owner", teamName: "Lakewood College", email: "jordan@example.com", phone: "(555) 555-0182", pin: "4821" } as never)).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("top 12 owners") });
      expect(mocks.supabaseRpc).not.toHaveBeenCalled();
      expect(mocks.supabaseRest).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("blocks a thirty-seventh owner from entering Big 36", async () => {
    mocks.getLeagueSnapshot.mockResolvedValue({ owners: Array.from({ length: 36 }, (_, index) => ({ id: `owner-${index}` })), divisions: [], totals: { ownerCount: 36 } });
    const caller = appRouter.createCaller(createContext("admin"));

    await expect(caller.league.admin.upsertOwner({ displayName: "Late Owner", teamName: "Late Team", email: "late@example.com", divisionId: null })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("36-owner") });
    expect(mocks.supabaseRest).not.toHaveBeenCalled();
  });

  it("serves the public league snapshot without requiring an owner account", async () => {
    const snapshot = { owners: [], divisions: [], totals: { ownerCount: 0 } };
    mocks.getLeagueSnapshot.mockResolvedValue(snapshot);
    const caller = appRouter.createCaller(createContext("user"));

    await expect(caller.league.snapshot()).resolves.toEqual(snapshot);
  });
});
