import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { positions, scoringEventTypes, type Position } from "../../drizzle/schema";
import { getAllDraftSlots, getDraftLotterySchedule, getOwnerDraftBoard, getDraftOwnerState, getDraftSlotByGroup, getDraftResearchCatalog, getLeagueSnapshot, getOrClaimOwner, getPublicDraftLottery, getScoreEvent, getScoringRulesForEvent } from "../league-data";
import { assertSchoolPositionAvailable, buildReversal, calculateEventScore, hasBalancedDraftAssignments, normalizeSchoolName } from "../league-scoring";
import { buildSerpentineTurns } from "../serpentine-draft";
import { DIVISION_COUNT, DRAFT_CLOCK_MS, DRAFT_PICK_COUNT, DRAFT_SCHOOL_POOL, INVITE_ONLY, INVITE_RULE, IS_POSTSEASON, LEAGUE_SIZE, OWNERS_PER_DIVISION, SEASON_TYPE, SITE_HOST, schoolIsInDraftPool } from "../../shared/league-config";
import { assertInauguralDraftOrderCanBePublished, assertInauguralDraftRoundIsOpen, assertInauguralDraftWindow, inauguralDraftWindow } from "../../shared/draft-schedule";
import { q, supabaseRest, supabaseRestAll, supabaseRpc } from "../supabase";
import { adminProcedure, protectedProcedure, publicProcedure, router } from "../_core/trpc";
import { getSessionCookieOptions } from "../_core/cookies";
import { issueOwnerSession, OWNER_SESSION_COOKIE, OWNER_SESSION_MS } from "../commissioner-auth";
import { yearOneRules } from "../year-one-rules";
import { runGamedayRefresh } from "../gameday-refresh";
import { syncFbsPoolAndSchedule } from "../gameday-refresh";
import { adaptLiveGameToLegacyPlays } from "../gameday-refresh";
import { resolveB36WeekNumber, sourceEventNeedsCorrection, sourceEventReversalPoints, reconcileGameAgainstFinalData } from "../gameday-refresh";
import { parseExternalAuditReport, planExternalAuditAdjustments } from "../external-audit";
import { replaySeasonResearch } from "../research-replay";
import { boxScoreFumbleCandidates, eligibleGameIdsForSchool, finalShutoutCandidates, fumbleRecoveryFromText, indexPlayStatsByPlayId, isSupersededInterceptionPlay, mapLivePlayToCandidates, matchBoxAthleteToRoster, normalizePlayText, normalizeSchoolForComparison, rosterMentionsInText, statsForPlay, type LivePosition, type PlayStatsIndex } from "../live-scoring";
import { decodeRegistrationLogo, hashRegistrationPin, normalizeRegistrationEmail, normalizeRegistrationPhone, verifyRegistrationPin } from "../registration";
import { storagePut } from "../storage";
import { notifyOwnerWhenUpcomingPickSafely, sendDraftSms } from "../draft-alerts";
import { activateNextPendingTurn } from "../draft-clock";
import { CFBD_QUOTA_FLOOR, getCfbdUsage, getGamePlayerStats, getLivePlays, getLiveScoreboard, getRegularSeasonGames, getRoster, getWeekPlays, getWeekPlayStats } from "../cfbd";
import { lotteryCommitment, LOTTERY_REVEAL_INTERVAL_SECONDS, secureShuffle } from "../draft-lottery";

const positionSchema = z.enum(positions);
const positionOrder = ["QB", "RB", "WR", "TE", "K", "DST"];
const eventTypeSchema = z.enum(scoringEventTypes);
const uuid = z.string().uuid();
const asError = (error: unknown): never => { throw new TRPCError({ code: "BAD_REQUEST", message: error instanceof Error ? error.message : "The requested Big 36 action could not be completed." }); };
const registrationTable = "b36_owner_registrations";
const registrationInput = z.object({
  displayName: z.string().trim().min(2).max(120), teamName: z.string().trim().min(2).max(120), nickname: z.string().trim().max(80).nullable().optional(), programIdentity: z.string().trim().max(240).nullable().optional(), inspiration: z.string().trim().max(240).nullable().optional(), primaryColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/).nullable().optional(), accentColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/).nullable().optional(), brandingNotes: z.string().trim().max(1000).nullable().optional(), rivalryPreference: z.string().trim().max(120).nullable().optional(), email: z.string().trim().email().max(254), phone: z.string().trim().min(10).max(32), pin: z.string().min(4).max(12), logoDataUrl: z.string().max(2_000_000).nullable().optional(),
});
const ownerProfileInput = z.object({
  displayName: z.string().trim().min(2).max(120),
  teamName: z.string().trim().min(2).max(120),
  nickname: z.string().trim().max(80).nullable().optional(),
  programIdentity: z.string().trim().max(240).nullable().optional(),
  inspiration: z.string().trim().max(240).nullable().optional(),
  primaryColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/).nullable().optional(),
  accentColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/).nullable().optional(),
  brandingNotes: z.string().trim().max(1000).nullable().optional(),
  rivalryPreference: z.string().trim().max(120).nullable().optional(),
  email: z.string().trim().email().max(254),
  phone: z.string().trim().min(10).max(32),
  currentPin: z.string().min(4).max(12).nullable().optional(),
  newPin: z.string().min(4).max(12).nullable().optional(),
  logoDataUrl: z.string().max(2_000_000).nullable().optional(),
});
const draftQueueUnitInput = z.object({ schoolName: z.string().trim().min(2).max(120), position: positionSchema });
type RegistrationRow = { id: string; display_name: string; team_name: string; nickname: string | null; program_identity: string | null; inspiration: string | null; primary_color: string | null; accent_color: string | null; branding_notes: string | null; rivalry_preference: string | null; email: string; phone_e164: string; logo_key: string | null; logo_url: string | null; status: "PENDING" | "APPROVED" | "DECLINED"; assigned_owner_id: string | null; review_note: string | null; created_at: string; reviewed_at: string | null };

export const leagueRouter = router({
  snapshot: publicProcedure.query(() => getLeagueSnapshot()),
  pressBoxArticles: publicProcedure.query(() => supabaseRest<Array<{ id: string; title: string; column_type: string; author_name: string; content: string; created_at: string }>>("b36_press_box_articles", { query: { select: "id,title,column_type,author_name,content,created_at", published: q.eq(true), order: "created_at.desc" } })),
  verifyPressBoxWriter: publicProcedure.input(z.object({ passphrase: z.string().trim().min(1).max(200) })).query(async ({ input }) => {
    const rows = await supabaseRest<Array<{ writer_name: string; column_type: string }>>("b36_press_box_writers", { query: { select: "writer_name,column_type", passphrase: q.eq(input.passphrase), active: q.eq(true), limit: "1" } });
    const writer = rows[0];
    if (!writer) return null;
    return { writerName: writer.writer_name, columnType: writer.column_type };
  }),
  submitPressBoxArticle: publicProcedure.input(z.object({ passphrase: z.string().trim().min(1).max(200), title: z.string().trim().min(1).max(200), content: z.string().trim().min(1).max(50000) })).mutation(async ({ input }) => {
    const rows = await supabaseRest<Array<{ writer_name: string; column_type: string }>>("b36_press_box_writers", { query: { select: "writer_name,column_type", passphrase: q.eq(input.passphrase), active: q.eq(true), limit: "1" } });
    const writer = rows[0];
    if (!writer) throw new Error("Invalid or expired access code.");
    const now = new Date().toISOString();
    await supabaseRest("b36_press_box_articles", { method: "POST", body: { title: input.title, column_type: writer.column_type, author_name: writer.writer_name, content: input.content, published: true, created_at: now, updated_at: now } });
    return { success: true as const };
  }),
  updateOwnPressBoxArticle: publicProcedure.input(z.object({ passphrase: z.string().trim().min(1).max(200), id: uuid, title: z.string().trim().min(1).max(200), content: z.string().trim().min(1).max(50000) })).mutation(async ({ input }) => {
    const writerRows = await supabaseRest<Array<{ writer_name: string; column_type: string }>>("b36_press_box_writers", { query: { select: "writer_name,column_type", passphrase: q.eq(input.passphrase), active: q.eq(true), limit: "1" } });
    const writer = writerRows[0];
    if (!writer) throw new Error("Invalid or expired access code.");
    const articleRows = await supabaseRest<Array<{ column_type: string }>>("b36_press_box_articles", { query: { select: "column_type", id: q.eq(input.id), limit: "1" } });
    if (articleRows[0]?.column_type !== writer.column_type) throw new Error("You can only edit columns in your own section.");
    await supabaseRest("b36_press_box_articles", { method: "PATCH", query: { id: q.eq(input.id) }, body: { title: input.title, content: input.content, updated_at: new Date().toISOString() } });
    return { success: true as const };
  }),
  deleteOwnPressBoxArticle: publicProcedure.input(z.object({ passphrase: z.string().trim().min(1).max(200), id: uuid })).mutation(async ({ input }) => {
    const writerRows = await supabaseRest<Array<{ writer_name: string; column_type: string }>>("b36_press_box_writers", { query: { select: "writer_name,column_type", passphrase: q.eq(input.passphrase), active: q.eq(true), limit: "1" } });
    const writer = writerRows[0];
    if (!writer) throw new Error("Invalid or expired access code.");
    const articleRows = await supabaseRest<Array<{ column_type: string }>>("b36_press_box_articles", { query: { select: "column_type", id: q.eq(input.id), limit: "1" } });
    if (articleRows[0]?.column_type !== writer.column_type) throw new Error("You can only delete columns in your own section.");
    await supabaseRest("b36_press_box_articles", { method: "DELETE", query: { id: q.eq(input.id) } });
    return { success: true as const };
  }),
  liveScores: publicProcedure.input(z.object({ scope: z.enum(["league", "all"]).default("league"), week: z.number().int().min(0).max(20).optional(), ownerId: uuid.optional() }).optional()).query(async ({ input }) => {
    const asText = (value: unknown): string | null => typeof value === "string" && value.length > 0 ? value : null;
    const asNumber = (value: unknown): number | null => {
      if (typeof value === "number" && Number.isFinite(value)) return value;
      if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
      return null;
    };
    const sumLineScores = (value: unknown): number | null => Array.isArray(value) ? value.reduce((sum: number | null, entry) => { const n = asNumber(entry); return n === null ? sum : (sum ?? 0) + n; }, null) : null;
    const [scoreboard, league, automationRows] = await Promise.all([getLiveScoreboard(), getLeagueSnapshot(), supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } })]);
    const season = automationRows[0]?.season;
    const scheduleGames = season ? await getRegularSeasonGames(season) : [];
    const scoreboardById = new Map(scoreboard.filter(game => game.id != null).map(game => [game.id, game]));
    const ownersBySchool = new Map<string, Array<{ teamName: string; position: string }>>();
    for (const owner of league.owners) for (const pick of owner.picks) {
      const key = pick.schoolName.toLowerCase();
      if (!ownersBySchool.has(key)) ownersBySchool.set(key, []);
      ownersBySchool.get(key)!.push({ teamName: owner.teamName, position: pick.position });
    }
    Array.from(ownersBySchool.values()).forEach(list => list.sort((a, b) => positionOrder.indexOf(a.position) - positionOrder.indexOf(b.position)));
    const availableWeeks = Array.from(new Set(scheduleGames.map(game => resolveB36WeekNumber(game)))).sort((a, b) => a - b);
    const now = Date.now();
    const currentWeek = availableWeeks.reduce((best, week) => scheduleGames.some(game => resolveB36WeekNumber(game) === week && new Date(game.startDate).getTime() <= now) ? week : best, availableWeeks[0] ?? 1);
    const targetWeek = input?.week ?? currentWeek;
    const weekGames = scheduleGames.filter(game => resolveB36WeekNumber(game) === targetWeek);
    const resolved = weekGames.map(game => {
      const live = scoreboardById.get(game.id);
      // The live scoreboard nests team info under homeTeam/awayTeam objects with full mascot names
      // (e.g. "TCU Horned Frogs") that won't match drafted school names (e.g. "TCU"). The season
      // schedule uses the short names owners actually drafted, so that stays the source of truth
      // for names/matching — only points and quarter-by-quarter scores are read from the live side.
      const homeTeam = asText(game.homeTeam) ?? asText(live?.homeTeam?.name) ?? "TBD";
      const awayTeam = asText(game.awayTeam) ?? asText(live?.awayTeam?.name) ?? "TBD";
      const status = asText(live?.status) ?? (game.completed ? "completed" : "scheduled");
      return {
        id: game.id, week: resolveB36WeekNumber(game), startDate: game.startDate, status,
        period: asNumber(live?.period), clock: asText(live?.clock),
        homeTeam, awayTeam,
        homePoints: asNumber(live?.homeTeam?.points) ?? sumLineScores(live?.homeTeam?.lineScores) ?? asNumber(game.homePoints) ?? 0,
        awayPoints: asNumber(live?.awayTeam?.points) ?? sumLineScores(live?.awayTeam?.lineScores) ?? asNumber(game.awayPoints) ?? 0,
      };
    });
    const myOwner = input?.ownerId ? league.owners.find(owner => owner.id === input.ownerId) : undefined;
    const mySchools = new Set((myOwner?.picks ?? []).map(pick => pick.schoolName.toLowerCase()));
    const scoped = myOwner
      ? resolved.filter(game => mySchools.has(game.homeTeam.toLowerCase()) || mySchools.has(game.awayTeam.toLowerCase()))
      : input?.scope === "all" ? resolved : resolved.filter(game => ownersBySchool.has(game.homeTeam.toLowerCase()) || ownersBySchool.has(game.awayTeam.toLowerCase()));
    const games = scoped
      .map(game => ({ ...game, homeOwners: ownersBySchool.get(game.homeTeam.toLowerCase()) ?? [], awayOwners: ownersBySchool.get(game.awayTeam.toLowerCase()) ?? [] }))
      .sort((a, b) => (a.status === "in_progress" ? 0 : 1) - (b.status === "in_progress" ? 0 : 1) || new Date(a.startDate).getTime() - new Date(b.startDate).getTime());
    return { week: targetWeek, currentWeek, availableWeeks, games };
  }),
  gameDetail: publicProcedure.input(z.object({ gameId: z.number(), week: z.number() })).query(async ({ input }) => {
    const [live, league] = await Promise.all([getLivePlays(input.gameId), getLeagueSnapshot()]);
    const ownersBySchool = new Map<string, Array<{ teamName: string; position: string }>>();
    for (const owner of league.owners) for (const pick of owner.picks) {
      const key = pick.schoolName.toLowerCase();
      if (!ownersBySchool.has(key)) ownersBySchool.set(key, []);
      ownersBySchool.get(key)!.push({ teamName: owner.teamName, position: pick.position });
    }
    Array.from(ownersBySchool.values()).forEach(list => list.sort((a, b) => positionOrder.indexOf(a.position) - positionOrder.indexOf(b.position)));
    // Plays are nested under each drive, in chronological order. Flatten them, and figure out the
    // defense for each play as "whichever of the two teams isn't currently on offense" — the live
    // feed only labels the team running the play, not who's defending.
    const teamNames = (live?.teams ?? []).map(team => team.team);
    // A raw score-delta comparison (does the running score change on this play?) sounds reasonable
    // but isn't - it catches drive-ending turnovers, penalty-adjustment plays, and the play right
    // after a real score, none of which are themselves a score. This checks the play's own text
    // directly for exactly the four scoring types requested: touchdowns, made extra points, made
    // field goals, and safeties - with negative guards so a missed/blocked attempt doesn't count.
    const isActualScoringPlay = (playType: string, playText: string) => {
      const type = (playType ?? "").toLowerCase();
      const text = (playText ?? "").toLowerCase();
      const failed = /(no good|missed|blocked|incomplete|fail)/.test(`${type} ${text}`);
      if (/touchdown/.test(`${type} ${text}`)) return true;
      if (!failed && (text.includes("field goal") || type.includes("field goal")) && (text.includes("good") || type.includes("good"))) return true;
      if (!failed && (text.includes("kick attempt good") || text.includes("kick is good") || type.includes("extra point") || type.includes("pat"))) return true;
      if (!failed && (/two.point conversion/.test(type) || /two.point conversion/.test(text) || /two point (pass|rush)/.test(type))) return true;
      if (text.includes("safety")) return true;
      return false;
    };
    const plays = (live?.drives ?? []).flatMap(drive => drive.plays).map(play => {
      const defense = teamNames.find(name => name !== play.team) ?? "";
      return {
        id: play.id, period: play.period ?? null, clock: play.clock || null,
        offense: play.team, defense,
        playType: play.playType ?? "Play", playText: play.playText ?? "", scoring: isActualScoringPlay(play.playType ?? "", play.playText ?? ""),
        offenseOwners: ownersBySchool.get(play.team.toLowerCase()) ?? [],
        defenseOwners: ownersBySchool.get(defense.toLowerCase()) ?? [],
      };
    });
    return plays;
  }),
  draftLottery: publicProcedure.query(() => getPublicDraftLottery()),
  draftLotterySchedule: publicProcedure.query(() => getDraftLotterySchedule()),
  registrationLanding: publicProcedure.query(() => supabaseRpc<{ approvedCount: number; capacity: number; registrationOpen: boolean }>("b36_registration_landing_status", {})),
  research: publicProcedure.input(z.object({ position: positionSchema.optional() }).optional()).query(({ input }) => getDraftResearchCatalog(input?.position)),
  owner: publicProcedure.input(z.object({ ownerId: uuid })).query(async ({ input }) => {
    const owner = (await getLeagueSnapshot()).owners.find(item => item.id === input.ownerId);
    if (!owner) throw new TRPCError({ code: "NOT_FOUND", message: "Big 36 team not found." });
    return owner;
  }),
  submitRegistration: publicProcedure.input(registrationInput).mutation(async ({ input }) => {
    if (INVITE_ONLY) throw new TRPCError({ code: "FORBIDDEN", message: `Registration is closed. ${INVITE_RULE}` });
    try {
      const email = normalizeRegistrationEmail(input.email); const phone = normalizeRegistrationPhone(input.phone);
      const logo = input.logoDataUrl ? decodeRegistrationLogo(input.logoDataUrl) : null;
      const storedLogo = logo ? await storagePut(`owner-registrations/${crypto.randomUUID()}.${logo.extension}`, logo.bytes, logo.contentType) : null;
      await supabaseRpc<string>("b36_submit_owner_registration", {
        p_display_name: input.displayName.trim(), p_team_name: input.teamName.trim(), p_nickname: input.nickname?.trim() || "", p_program_identity: input.programIdentity?.trim() || "", p_inspiration: input.inspiration?.trim() || "", p_primary_color: input.primaryColor ?? "", p_accent_color: input.accentColor ?? "", p_branding_notes: input.brandingNotes?.trim() || "", p_rivalry_preference: input.rivalryPreference?.trim() || "", p_email: email, p_phone_e164: phone, p_pin_hash: hashRegistrationPin(input.pin), p_logo_key: storedLogo?.key ?? "", p_logo_url: storedLogo?.url ?? "",
      });
      return { success: true as const };
    } catch (error) { asError(error); }
  }),
  myProfile: protectedProcedure.query(async ({ ctx }) => {
    const email = normalizeRegistrationEmail(ctx.user.email ?? "");
    const registrations = await supabaseRest<RegistrationRow[]>(registrationTable, { query: { select: "id,display_name,team_name,nickname,program_identity,inspiration,primary_color,accent_color,branding_notes,rivalry_preference,email,phone_e164,logo_key,logo_url,status,assigned_owner_id,review_note,created_at,reviewed_at", email: q.eq(email), status: q.eq("APPROVED"), order: "reviewed_at.desc", limit: "1" } });
    const registration = registrations[0];
    if (!registration?.assigned_owner_id) throw new TRPCError({ code: "FORBIDDEN", message: "Your approved 36 Football program is not linked yet." });
    const owner = (await getLeagueSnapshot()).owners.find(item => item.id === registration.assigned_owner_id);
    return {
      registration: {
        id: registration.id,
        ownerId: registration.assigned_owner_id,
        displayName: registration.display_name,
        teamName: registration.team_name,
        nickname: registration.nickname,
        programIdentity: registration.program_identity,
        inspiration: registration.inspiration,
        primaryColor: registration.primary_color,
        accentColor: registration.accent_color,
        brandingNotes: registration.branding_notes,
        rivalryPreference: registration.rivalry_preference,
        email: registration.email,
        phone: registration.phone_e164,
        logoUrl: registration.logo_url,
      },
      owner: owner ?? null,
    };
  }),
  updateMyProfile: protectedProcedure.input(ownerProfileInput).mutation(async ({ ctx, input }) => {
    try {
      const email = normalizeRegistrationEmail(ctx.user.email ?? "");
      const registrations = await supabaseRest<Array<RegistrationRow & { pin_hash: string }>>(registrationTable, { query: { select: "id,display_name,team_name,nickname,program_identity,inspiration,primary_color,accent_color,branding_notes,rivalry_preference,email,phone_e164,logo_key,logo_url,status,assigned_owner_id,review_note,created_at,reviewed_at,pin_hash", email: q.eq(email), status: q.eq("APPROVED"), order: "reviewed_at.desc", limit: "1" } });
      const registration = registrations[0];
      if (!registration?.assigned_owner_id) throw new Error("Your approved 36 Football program is not linked yet.");
      const nextEmail = normalizeRegistrationEmail(input.email);
      const emailChanged = nextEmail !== email;
      if ((input.newPin || emailChanged) && (!input.currentPin || !verifyRegistrationPin(input.currentPin, registration.pin_hash))) throw new Error("Enter your current PIN before changing your email or PIN.");
      if (emailChanged) {
        const [registrationMatches, ownerMatches] = await Promise.all([
          supabaseRest<Array<{ id: string }>>(registrationTable, { query: { select: "id", email: q.eq(nextEmail) } }),
          supabaseRest<Array<{ id: string }>>("b36_owners", { query: { select: "id", email: q.eq(nextEmail) } }),
        ]);
        if (registrationMatches.some(item => item.id !== registration.id) || ownerMatches.some(item => item.id !== registration.assigned_owner_id)) throw new Error("That email is already associated with another 36 Football program.");
      }
      const snapshot = await getLeagueSnapshot();
      const duplicateTeam = snapshot.owners.find(owner => owner.id !== registration.assigned_owner_id && owner.teamName.trim().toLowerCase() === input.teamName.trim().toLowerCase());
      if (duplicateTeam) throw new Error("Another 36 Football program already uses that team name.");
      const logo = input.logoDataUrl ? decodeRegistrationLogo(input.logoDataUrl) : null;
      const storedLogo = logo ? await storagePut(`owner-profiles/${registration.assigned_owner_id}/${crypto.randomUUID()}.${logo.extension}`, logo.bytes, logo.contentType) : null;
      const values = {
        display_name: input.displayName.trim(), team_name: input.teamName.trim(), nickname: input.nickname?.trim() || null, program_identity: input.programIdentity?.trim() || null,
        inspiration: input.inspiration?.trim() || null, primary_color: input.primaryColor ?? null, accent_color: input.accentColor ?? null,
        branding_notes: input.brandingNotes?.trim() || null, rivalry_preference: input.rivalryPreference?.trim() || null,
        phone_e164: normalizeRegistrationPhone(input.phone), ...(storedLogo ? { logo_key: storedLogo.key, logo_url: storedLogo.url } : {}),
      };
      const now = new Date().toISOString();
      await supabaseRest("b36_owners", { method: "PATCH", query: { id: q.eq(registration.assigned_owner_id) }, body: { display_name: values.display_name, team_name: values.team_name, email: nextEmail, nickname: values.nickname, program_identity: values.program_identity, primary_color: values.primary_color, accent_color: values.accent_color, branding_notes: values.branding_notes, rivalry_preference: values.rivalry_preference, ...(storedLogo ? { logo_url: storedLogo.url } : {}) } });
      await supabaseRest(registrationTable, { method: "PATCH", query: { id: q.eq(registration.id) }, body: { ...values, email: nextEmail, ...(input.newPin ? { pin_hash: hashRegistrationPin(input.newPin) } : {}), updated_at: now } });
      let expiresAt: string | undefined;
      if (emailChanged) {
        await supabaseRest("b36_owner_sessions", { method: "PATCH", query: { registration_id: q.eq(registration.id), revoked_at: q.isNull }, body: { revoked_at: now }, prefer: "return=minimal" });
        const session = await issueOwnerSession(registration.id, registration.assigned_owner_id, nextEmail);
        ctx.res.cookie(OWNER_SESSION_COOKIE, session.token, { ...getSessionCookieOptions(ctx.req), maxAge: OWNER_SESSION_MS });
        expiresAt = session.expiresAt.toISOString();
      }
      await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "OWNER_PROFILE_UPDATED", entity_type: "b36_owners", entity_id: registration.assigned_owner_id, detail: { registration_id: registration.id, logo_updated: Boolean(storedLogo), pin_updated: Boolean(input.newPin), email_changed: emailChanged } } });
      return { success: true as const, emailChanged, expiresAt };
    } catch (error) { asError(error); }
  }),
  myDraftBoard: protectedProcedure.input(z.object({ position: positionSchema.optional() }).optional()).query(async ({ ctx, input }) => {
    const owner = await getOrClaimOwner(ctx.user.openId, ctx.user.email);
    if (!owner) throw new TRPCError({ code: "FORBIDDEN", message: "Your approved program is not linked to a draft slot yet." });
    return getOwnerDraftBoard(owner.id, input?.position);
  }),
  addMyDraftQueueEntry: protectedProcedure.input(draftQueueUnitInput).mutation(async ({ ctx, input }) => {
    try {
      const owner = await getOrClaimOwner(ctx.user.openId, ctx.user.email);
      if (!owner) throw new Error("Your approved program is not linked to a draft slot yet.");
      const board = await getOwnerDraftBoard(owner.id, input.position);
      const normalizedSchool = input.schoolName.trim().toLowerCase();
      const unit = board.availableUnits.find(candidate => candidate.schoolName.trim().toLowerCase() === normalizedSchool && candidate.position === input.position);
      if (!unit) throw new Error("That school-position unit is no longer available.");
      if (!unit.canQueue) throw new Error(`You have already drafted your ${input.position} unit.`);
      if (unit.isQueued) throw new Error("That unit is already in your draft queue.");
      const priority = Math.max(0, ...board.queue.map(entry => entry.priority)) + 1;
      const createdEntries = await supabaseRest<Array<{ id: string }>>("b36_draft_queue_entries", { method: "POST", body: { owner_id: owner.id, school_name: unit.schoolName, position: unit.position, priority } });
      const createdEntry = createdEntries[0];
      if (!createdEntry?.id) throw new Error("The draft queue entry could not be saved.");
      await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "OWNER_DRAFT_QUEUE_ADDED", entity_type: "b36_draft_queue_entries", entity_id: createdEntry.id, detail: { school_name: unit.schoolName, position: unit.position, priority } } });
      return { success: true as const };
    } catch (error) { asError(error); }
  }),
  removeMyDraftQueueEntry: protectedProcedure.input(z.object({ entryId: uuid })).mutation(async ({ ctx, input }) => {
    try {
      const owner = await getOrClaimOwner(ctx.user.openId, ctx.user.email);
      if (!owner) throw new Error("Your approved program is not linked to a draft slot yet.");
      const entries = await supabaseRest<Array<{ id: string }>>("b36_draft_queue_entries", { query: { select: "id", id: q.eq(input.entryId), owner_id: q.eq(owner.id), limit: "1" } });
      if (!entries[0]) throw new Error("That draft-queue entry is not available to remove.");
      await supabaseRest("b36_draft_queue_entries", { method: "DELETE", query: { id: q.eq(input.entryId), owner_id: q.eq(owner.id) } });
      return { success: true as const };
    } catch (error) { asError(error); }
  }),
  reorderMyDraftQueue: protectedProcedure.input(z.object({ entryIds: z.array(uuid).min(1).max(DRAFT_PICK_COUNT) })).mutation(async ({ ctx, input }) => {
    try {
      const owner = await getOrClaimOwner(ctx.user.openId, ctx.user.email);
      if (!owner) throw new Error("Your approved program is not linked to a draft slot yet.");
      const entries = await supabaseRest<Array<{ id: string; priority: number }>>("b36_draft_queue_entries", { query: { select: "id,priority", owner_id: q.eq(owner.id), order: "priority.asc" } });
      const existingIds = new Set(entries.map(entry => entry.id));
      if (entries.length !== input.entryIds.length || input.entryIds.some(id => !existingIds.has(id)) || new Set(input.entryIds).size !== input.entryIds.length) throw new Error("Your queue changed in another session. Refresh it before reordering.");
      const now = new Date().toISOString();
      for (const entry of entries) await supabaseRest("b36_draft_queue_entries", { method: "PATCH", query: { id: q.eq(entry.id), owner_id: q.eq(owner.id) }, body: { priority: 10_000 + entry.priority, updated_at: now } });
      for (let index = 0; index < input.entryIds.length; index += 1) await supabaseRest("b36_draft_queue_entries", { method: "PATCH", query: { id: q.eq(input.entryIds[index]), owner_id: q.eq(owner.id) }, body: { priority: index + 1, updated_at: now } });
      return { success: true as const };
    } catch (error) { asError(error); }
  }),
  myDraft: protectedProcedure.query(({ ctx }) => getDraftOwnerState(ctx.user.openId, ctx.user.email)),
  teamBranding: publicProcedure.input(z.object({ ownerId: uuid })).query(async ({ input }) => {
    const registrations = await supabaseRest<Array<{ nickname: string | null; program_identity: string | null; inspiration: string | null; rivalry_preference: string | null; logo_url: string | null }>>(registrationTable, { query: { select: "nickname,program_identity,inspiration,rivalry_preference,logo_url", assigned_owner_id: q.eq(input.ownerId), status: q.eq("APPROVED"), limit: "1" } });
    const registration = registrations[0];
    if (!registration) return null;
    return { nickname: registration.nickname, programIdentity: registration.program_identity, inspiration: registration.inspiration, rivalryPreference: registration.rivalry_preference, logoUrl: registration.logo_url };
  }),
  futureIdeas: protectedProcedure.query(() => supabaseRest<Array<{ id: string; title: string; content: string; submitted_by_team_name: string | null; created_at: string }>>("b36_future_ideas", { query: { select: "id,title,content,submitted_by_team_name,created_at", is_owner_submitted: q.eq(true), order: "created_at.desc" } })),
  submitFutureIdea: protectedProcedure.input(z.object({ title: z.string().trim().min(1).max(200), content: z.string().trim().min(1).max(5000) })).mutation(async ({ ctx, input }) => {
    try {
      const owner = await getOrClaimOwner(ctx.user.openId, ctx.user.email);
      if (!owner) throw new Error("Your approved program is not linked to a draft slot yet.");
      const now = new Date().toISOString();
      await supabaseRest("b36_future_ideas", { method: "POST", body: { title: input.title, season: "Owner suggestions", status: "SUBMITTED", content: input.content, created_by_open_id: ctx.user.openId, submitted_by_owner_id: owner.id, submitted_by_team_name: owner.teamName, is_owner_submitted: true, created_at: now, updated_at: now } });
      return { success: true as const };
    } catch (error) { asError(error); }
  }),
  submitMyPick: protectedProcedure.input(z.object({ position: positionSchema, schoolName: z.string().trim().min(2).max(120) })).mutation(async ({ ctx, input }) => {
    const owner = await getOrClaimOwner(ctx.user.openId, ctx.user.email);
    if (!owner) throw new TRPCError({ code: "FORBIDDEN", message: "Your email has not been assigned to a Big 36 owner record yet." });
    try {
      assertInauguralDraftWindow();
      const normalizedSchool = normalizeSchoolName(input.schoolName);
      const fbsPool = await supabaseRest<Array<{ school_name: string }>>("b36_fbs_schools", { query: { select: "school_name", season: q.eq(2026) } });
      if (!fbsPool.some(team => normalizeSchoolName(team.school_name).toLowerCase() === normalizedSchool.toLowerCase())) throw new Error("Choose a school from the official 2026 FBS pool.");
      if (!schoolIsInDraftPool(normalizedSchool, DRAFT_SCHOOL_POOL, value => normalizeSchoolName(value).toLowerCase())) throw new Error(`${normalizedSchool} is not in this league's draft pool (${DRAFT_SCHOOL_POOL.join(", ")}).`);
      const pick = await supabaseRpc<{ id: string; draft_position: number }>("b36_submit_serpentine_pick", { p_owner_open_id: ctx.user.openId, p_position: input.position, p_school_name: normalizedSchool });
      await supabaseRest("b36_draft_queue_entries", { method: "DELETE", query: { owner_id: q.eq(owner.id), position: q.eq(input.position) } });
      await notifyOwnerWhenUpcomingPickSafely();
      return { success: true as const, draftPosition: pick.draft_position };
    } catch (error) { asError(error); }
  }),
  divisionMessages: publicProcedure.input(z.object({ divisionId: z.string() })).query(async ({ input }) => {
    const league = await getLeagueSnapshot();
    const ownersByIdInDivision = new Map(league.owners.filter(owner => owner.divisionId === input.divisionId).map(owner => [owner.id, owner]));
    const rows = await supabaseRestAll<{ id: string; division_id: string; owner_id: string; body: string; created_at: string }>("b36_messages", { query: { select: "*", division_id: q.eq(input.divisionId), order: "created_at.desc" } });
    return rows.map(row => { const owner = ownersByIdInDivision.get(row.owner_id) ?? league.owners.find(item => item.id === row.owner_id); return { id: row.id, body: row.body, createdAt: row.created_at, ownerId: row.owner_id, teamName: owner?.teamName ?? "Unknown team", logoUrl: owner?.logoUrl ?? null }; });
  }),
  postDivisionMessage: protectedProcedure.input(z.object({ divisionId: z.string(), body: z.string().min(1).max(500) })).mutation(async ({ ctx, input }) => {
    const owner = await getOrClaimOwner(ctx.user.openId, ctx.user.email);
    if (!owner) throw new TRPCError({ code: "FORBIDDEN", message: "Your approved 36 Football program is not linked yet." });
    if (owner.divisionId !== input.divisionId) throw new TRPCError({ code: "FORBIDDEN", message: "You can only post in your own conference/division board." });
    const [row] = await supabaseRest<Array<{ id: string; division_id: string; owner_id: string; body: string; created_at: string }>>("b36_messages", { method: "POST", body: { division_id: input.divisionId, owner_id: owner.id, body: input.body.trim() } });
    return { id: row.id, body: row.body, createdAt: row.created_at, ownerId: owner.id, teamName: owner.teamName, logoUrl: owner.logoUrl ?? null };
  }),
  admin: router({
    // One-off diagnostic: the whole "reconcile against final data" effort so far checks our numbers
    // against CFBD's own final feed, not against stats.ncaa.org (the site the real external audit
    // actually reads from) - CFBD is just what's reachable. Before building anything more on top of
    // that, this settles whether stats.ncaa.org can even be reached from a real deployed server at
    // all. Two earlier signals already point toward "no": this sandbox's own outbound proxy refused
    // to open a connection to it, and separately Anthropic's own WebFetch tooling (different
    // infrastructure entirely) got a 403 back from the real site - a 403 from a general-purpose
    // fetcher is evidence of anti-bot protection on NCAA's side, not an artifact of this sandbox. This
    // endpoint tries the fetch from production itself, which is the one thing neither earlier signal
    // could confirm. Defaults to the site's homepage since that needs no prior knowledge of NCAA's
    // box-score URL scheme; pass a specific box-score URL once/if basic reachability is confirmed.
    debugTestNcaaFetch: adminProcedure.input(z.object({ url: z.string().url().optional() })).query(async ({ input }) => {
      const url = input.url ?? "https://stats.ncaa.org/";
      try {
        const response = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36", "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" } });
        const text = await response.text();
        return { url, status: response.status, ok: response.ok, contentType: response.headers.get("content-type"), bodyLength: text.length, bodyPreview: text.slice(0, 800) };
      } catch (error) {
        return { url, error: error instanceof Error ? error.message : String(error) };
      }
    }),
    deleteDivisionMessage: adminProcedure.input(z.object({ messageId: z.string() })).mutation(async ({ input }) => {
      await supabaseRest("b36_messages", { method: "DELETE", query: { id: q.eq(input.messageId) } });
      return { success: true as const };
    }),
    allPressBoxWriters: adminProcedure.query(() => supabaseRest<Array<{ id: string; writer_name: string; column_type: string; passphrase: string; active: boolean; created_at: string }>>("b36_press_box_writers", { query: { select: "*", order: "created_at.desc" } })),
    createPressBoxWriter: adminProcedure.input(z.object({ writerName: z.string().trim().min(1).max(100), columnType: z.enum(["monday_recap", "wednesday_mike_drop", "friday_preview"]), passphrase: z.string().trim().min(4).max(200) })).mutation(async ({ input }) => {
      await supabaseRest("b36_press_box_writers", { method: "POST", body: { writer_name: input.writerName, column_type: input.columnType, passphrase: input.passphrase, active: true } });
      return { success: true as const };
    }),
    updatePressBoxWriter: adminProcedure.input(z.object({ id: uuid, writerName: z.string().trim().min(1).max(100), columnType: z.enum(["monday_recap", "wednesday_mike_drop", "friday_preview"]), passphrase: z.string().trim().min(4).max(200), active: z.boolean() })).mutation(async ({ input }) => {
      await supabaseRest("b36_press_box_writers", { method: "PATCH", query: { id: q.eq(input.id) }, body: { writer_name: input.writerName, column_type: input.columnType, passphrase: input.passphrase, active: input.active } });
      return { success: true as const };
    }),
    deletePressBoxWriter: adminProcedure.input(z.object({ id: uuid })).mutation(async ({ input }) => {
      await supabaseRest("b36_press_box_writers", { method: "DELETE", query: { id: q.eq(input.id) } });
      return { success: true as const };
    }),
    allPressBoxArticles: adminProcedure.query(() => supabaseRest<Array<{ id: string; title: string; column_type: string; author_name: string; content: string; published: boolean; created_at: string; updated_at: string }>>("b36_press_box_articles", { query: { select: "*", order: "created_at.desc" } })),
    createPressBoxArticle: adminProcedure.input(z.object({ title: z.string().trim().min(1).max(200), columnType: z.enum(["monday_recap", "wednesday_mike_drop", "friday_preview"]), authorName: z.string().trim().min(1).max(100), content: z.string().trim().min(1).max(50000) })).mutation(async ({ ctx, input }) => {
      const now = new Date().toISOString();
      await supabaseRest("b36_press_box_articles", { method: "POST", body: { title: input.title, column_type: input.columnType, author_name: input.authorName, content: input.content, published: true, created_by_open_id: ctx.user.openId, created_at: now, updated_at: now } });
      return { success: true as const };
    }),
    updatePressBoxArticle: adminProcedure.input(z.object({ id: uuid, title: z.string().trim().min(1).max(200), columnType: z.enum(["monday_recap", "wednesday_mike_drop", "friday_preview"]), authorName: z.string().trim().min(1).max(100), content: z.string().trim().min(1).max(50000), published: z.boolean() })).mutation(async ({ input }) => {
      await supabaseRest("b36_press_box_articles", { method: "PATCH", query: { id: q.eq(input.id) }, body: { title: input.title, column_type: input.columnType, author_name: input.authorName, content: input.content, published: input.published, updated_at: new Date().toISOString() } });
      return { success: true as const };
    }),
    deletePressBoxArticle: adminProcedure.input(z.object({ id: uuid })).mutation(async ({ input }) => {
      await supabaseRest("b36_press_box_articles", { method: "DELETE", query: { id: q.eq(input.id) } });
      return { success: true as const };
    }),
    debugRawScoreboard: adminProcedure.query(async () => {
      const scoreboard = await getLiveScoreboard();
      return scoreboard.filter(game => game.status === "in_progress");
    }),
    // Reproduce mapLivePlayToCandidates with the REAL production inputs (real roster, real stats,
    // real drafted selections) for one specific play - to see definitively whether candidate
    // generation itself succeeds with live data, versus a synthetic unit test's simplified inputs.
    debugCandidatesForPlay: adminProcedure.input(z.object({ week: z.number(), playId: z.number() })).query(async ({ input }) => {
      try {
        const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
        const season = automationRows[0]?.season;
        if (!season) throw new Error("No season configured.");
        const [plays, stats, league] = await Promise.all([getWeekPlays(season, input.week), getWeekPlayStats(season, input.week), getLeagueSnapshot()]);
        const play = plays.find(p => String(p.id) === String(input.playId));
        if (!play) throw new Error(`Play ${input.playId} not found in week ${input.week}.`);
        const playStats = stats.filter(stat => String(stat.playId) === String(play.id));
        const roster = await getRoster(play.offense, season);
        const selectedSchoolPositions = league.owners.flatMap(owner => owner.picks.map(pick => ({ schoolName: pick.schoolName, position: pick.position as LivePosition, draftSlotId: pick.id, ownerName: owner.teamName })));
        const candidates = mapLivePlayToCandidates({ play, stats: playStats, roster, selectedSchoolPositions, provisional: false });
        return { play, playStatsCount: playStats.length, rosterSize: roster.length, candidates, threw: null };
      } catch (error) {
        return { threw: { message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : null } };
      }
    }),
    debugRawPlays: adminProcedure.input(z.object({ week: z.number(), gameId: z.number().optional(), team: z.string().optional() })).query(async ({ input }) => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      const plays = await getWeekPlays(season, input.week);
      if (input.gameId) return plays.filter(play => play.gameId === input.gameId);
      if (input.team) return plays.filter(play => play.offense?.toLowerCase().includes(input.team!.toLowerCase()) || play.defense?.toLowerCase().includes(input.team!.toLowerCase()));
      return { totalPlays: plays.length, sample: plays.slice(0, 5), uniqueGameIds: Array.from(new Set(plays.map(play => play.gameId))).slice(0, 100) };
    }),
    debugRawPlayStats: adminProcedure.input(z.object({ week: z.number(), playId: z.number().optional(), statTypeSearch: z.string().optional() })).query(async ({ input }) => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      const stats = await getWeekPlayStats(season, input.week);
      if (input.playId) return stats.filter(stat => String(stat.playId) === String(input.playId));
      if (input.statTypeSearch) {
        const term = input.statTypeSearch.toLowerCase();
        const matches = stats.filter(stat => stat.statType.toLowerCase().includes(term));
        return { totalStatsThisWeek: stats.length, matchCount: matches.length, sample: matches.slice(0, 20), uniqueStatTypesOverall: Array.from(new Set(stats.map(stat => stat.statType))) };
      }
      return { totalStatsThisWeek: stats.length, uniqueStatTypes: Array.from(new Set(stats.map(stat => stat.statType))) };
    }),
    debugGamePlayerStats: adminProcedure.input(z.object({ week: z.number(), team: z.string() })).query(async ({ input }) => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      return getGamePlayerStats(season, input.week, input.team);
    }),
    debugSlotSummary: adminProcedure.input(z.object({ gameId: z.number(), school: z.string() })).query(async ({ input }) => {
      const league = await getLeagueSnapshot();
      const slots = league.owners.flatMap(owner => owner.picks.filter(pick => pick.schoolName === input.school).map(pick => ({ position: pick.position, draftSlotId: pick.id, teamName: owner.teamName })));
      const results: Array<Record<string, unknown>> = [];
      for (const slot of slots) {
        const rows = await supabaseRest<Array<{ id: string; event_type: string; computed_points: number; audit_action: string; recorded_by_open_id: string; is_provisional: boolean; source_event_key: string | null; correction_of_event_id: string | null }>>("b36_scoring_events", { query: { select: "id,event_type,computed_points,audit_action,recorded_by_open_id,is_provisional,source_event_key,correction_of_event_id", draft_slot_id: q.eq(slot.draftSlotId), source_game_id: q.eq(input.gameId) } });
        const reversedIds = new Set(rows.filter(row => row.audit_action === "REVERSAL" && row.correction_of_event_id).map(row => row.correction_of_event_id));
        const active = rows.filter(row => row.audit_action !== "REVERSAL" && !reversedIds.has(row.id));
        const netTotal = rows.reduce((sum, row) => sum + row.computed_points, 0);
        results.push({ position: slot.position, teamName: slot.teamName, netTotal, activeEntryCount: active.length, activeEntries: active.map(row => ({ eventType: row.event_type, points: row.computed_points, key: row.source_event_key, official: !row.is_provisional })), totalRowCount: rows.length });
      }
      return results;
    }),
    // One-time diagnostic: does ESPN's hidden site API respond to server-side requests at all, and
    // if so, what does it return for a real game? This writes nothing and is not on any scoring
    // path - purely to inform whether ESPN is viable as a data source before any real integration
    // work happens. Safe to delete once that decision is made.
    debugEspnFetch: adminProcedure.input(z.object({ gameId: z.number() })).query(async ({ input }) => {
      const url = `https://site.api.espn.com/apis/site/v2/sports/football/college-football/summary?event=${input.gameId}`;
      const startedAt = Date.now();
      let status: number | null = null; let bodyText = ""; let fetchError: string | null = null;
      try {
        const response = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36" } });
        status = response.status;
        bodyText = await response.text();
      } catch (error) { fetchError = error instanceof Error ? error.message : String(error); }
      const durationMs = Date.now() - startedAt;
      if (fetchError || status !== 200) return { url, status, durationMs, fetchError, ok: false, bodyPreview: bodyText.slice(0, 2000) };
      let parsed: unknown; let parseError: string | null = null;
      try { parsed = JSON.parse(bodyText); } catch (error) { parseError = error instanceof Error ? error.message : String(error); }
      if (parseError || !parsed || typeof parsed !== "object") return { url, status, durationMs, ok: false, parseError, bodyPreview: bodyText.slice(0, 2000) };
      const data = parsed as Record<string, unknown>;
      const header = data.header as Record<string, unknown> | undefined;
      const competitions = (header?.competitions as Array<Record<string, unknown>> | undefined) ?? [];
      const competitors = (competitions[0]?.competitors as Array<Record<string, unknown>> | undefined) ?? [];
      const plays = (data.plays as Array<Record<string, unknown>> | undefined) ?? [];
      const scoringPlays = (data.scoringPlays as Array<Record<string, unknown>> | undefined) ?? [];
      const boxscore = data.boxscore as Record<string, unknown> | undefined;
      const boxscorePlayers = (boxscore?.players as Array<Record<string, unknown>> | undefined) ?? [];
      return {
        url, status, durationMs, ok: true, bodyLength: bodyText.length,
        teams: competitors.map(competitor => ({ team: (competitor.team as Record<string, unknown> | undefined)?.displayName, homeAway: competitor.homeAway, score: competitor.score })),
        playCount: plays.length,
        scoringPlayCount: scoringPlays.length,
        scoringPlaysSample: scoringPlays.slice(0, 15).map(play => ({ text: play.text, type: (play.type as Record<string, unknown> | undefined)?.text, awayScore: play.awayScore, homeScore: play.homeScore })),
        boxscoreTeamCount: boxscorePlayers.length,
        boxscoreCategorySample: boxscorePlayers[0] ? { team: ((boxscorePlayers[0].team as Record<string, unknown> | undefined)?.displayName), categories: (boxscorePlayers[0].statistics as Array<Record<string, unknown>> | undefined)?.map(category => category.name) } : null,
      };
    }),
    // One-time diagnostic for the Week 0 / Week 1 split: lists every CFBD week-1 game with its
    // computed b36 bucket, and whether it currently has any b36_scoring_events attached (and to
    // which week_id) - so the actual database migration can target exact, verified game ids rather
    // than a guessed date range. Not on any scoring path; safe to remove once the split is applied.
    // Read-only sweep for exactly one class of miss: special-teams touchdowns and blocked kicks
    // that CFBD's play feed lists the KICKING team as "offense" for, which pre-fix code credited to
    // the wrong (often undrafted) side and silently dropped. Re-derives candidates with today's
    // fixed attribution logic and reports any that aren't yet in the ledger - narrow on purpose
    // (a handful of event types, not a full point reconciliation) so it stays fast and safe, unlike
    // the earlier full-season audit tool which hit CFBD rate limits and Vercel's timeout.
    // Backfill: existing scoring events (recorded before the play-text-in-note fix shipped) are
    // missing the actual CFBD play description. Only touches rows written from a real per-play key
    // (cfbd-live-refresh / cfbd-final-reconciliation) - live-detection keys use a synthetic
    // transformed id that can't be matched back to a real play, and manual/box-score entries already
    // have hand-written descriptions in their notes. Insert-only in spirit: PATCHes a note field,
    // never touches points, and skips any row whose note already has the "— "..."" marker so it's
    // safe to re-run.
    backfillPlayText: adminProcedure.input(z.object({ startDate: z.string(), endDate: z.string(), dryRun: z.boolean().default(true) })).mutation(async ({ input }) => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      const schedule = await getRegularSeasonGames(season);
      const start = new Date(input.startDate), end = new Date(input.endDate);
      end.setUTCHours(23, 59, 59, 999);
      const games = schedule.filter(game => { const played = new Date(game.startDate); return game.completed && played >= start && played <= end; });
      const gameIds = games.map(game => game.id);
      if (!gameIds.length) return { season, startDate: input.startDate, endDate: input.endDate, gamesChecked: 0, updated: 0, planned: [] as Array<{ id: string; sourceEventKey: string; oldNote: string | null; newNote: string }> };
      const rows = await supabaseRestAll<{ id: string; source_event_key: string | null; source_game_id: number | null; note: string | null; audit_action: string; recorded_by_open_id: string }>("b36_scoring_events", { query: { select: "id,source_event_key,source_game_id,note,audit_action,recorded_by_open_id", source_game_id: `in.(${gameIds.join(",")})`, order: "created_at.asc" } });
      const eligibleRows = rows.filter(row => row.audit_action === "ENTRY" && ["cfbd-live-refresh", "cfbd-final-reconciliation"].includes(row.recorded_by_open_id) && row.source_event_key && !row.note?.includes(' — "'));
      const weekNumbers = Array.from(new Set(games.map(game => game.week)));
      const playTextByWeekAndId = new Map<number, Map<string, string>>();
      for (const week of weekNumbers) {
        const plays = await getWeekPlays(season, week);
        const map = new Map<string, string>();
        for (const play of plays) if (play.playText) map.set(String(play.id), play.playText);
        playTextByWeekAndId.set(week, map);
      }
      const planned: Array<{ id: string; sourceEventKey: string; oldNote: string | null; newNote: string }> = [];
      for (const row of eligibleRows) {
        const game = games.find(item => item.id === row.source_game_id);
        if (!game) continue;
        const playId = row.source_event_key!.split(":")[0];
        const playText = playTextByWeekAndId.get(game.week)?.get(playId);
        if (!playText) continue;
        planned.push({ id: row.id, sourceEventKey: row.source_event_key!, oldNote: row.note, newNote: `${row.note ?? ""} — "${playText.trim()}"` });
      }
      let updated = 0;
      if (!input.dryRun) {
        for (const item of planned) {
          await supabaseRest("b36_scoring_events", { method: "PATCH", query: { id: q.eq(item.id) }, body: { note: item.newNote } });
          updated += 1;
        }
      }
      return { season, startDate: input.startDate, endDate: input.endDate, dryRun: input.dryRun, gamesChecked: games.length, eligibleRowCount: eligibleRows.length, updated, planned };
    }),
    debugSpecialTeamsSweep: adminProcedure.input(z.object({ startDate: z.string(), endDate: z.string() })).mutation(async ({ input }) => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      const [schedule, league] = await Promise.all([getRegularSeasonGames(season), getLeagueSnapshot()]);
      const start = new Date(input.startDate), end = new Date(input.endDate);
      end.setUTCHours(23, 59, 59, 999);
      const selected = league.owners.flatMap(owner => owner.picks.map(pick => ({ schoolName: pick.schoolName, position: pick.position as LivePosition, draftSlotId: pick.id, ownerName: owner.teamName })));
      const draftedSchools = new Set(selected.map(pick => pick.schoolName));
      const games = schedule.filter(game => {
        const played = new Date(game.startDate);
        return game.completed && played >= start && played <= end && (draftedSchools.has(game.homeTeam) || draftedSchools.has(game.awayTeam));
      });
      const specialTeamsEventTypes = new Set(["KICK_RETURN_TOUCHDOWN", "PUNT_RETURN_TOUCHDOWN", "BLOCKED_KICK_RETURN_TOUCHDOWN", "OTHER_SPECIAL_TEAMS_TOUCHDOWN", "BLOCKED_FIELD_GOAL", "BLOCKED_PUNT"]);
      const weekNumbers = Array.from(new Set(games.map(game => game.week)));
      const playsByWeek = new Map<number, Awaited<ReturnType<typeof getWeekPlays>>>();
      const statsByWeek = new Map<number, PlayStatsIndex>();
      for (const week of weekNumbers) { playsByWeek.set(week, await getWeekPlays(season, week)); statsByWeek.set(week, indexPlayStatsByPlayId(await getWeekPlayStats(season, week))); }
      const rosterCache = new Map<string, Awaited<ReturnType<typeof getRoster>>>();
      const missing: Array<{ gameId: number; game: string; owner: string; school: string; position: string; eventType: string; points: number; note: string; key: string }> = [];
      for (const game of games) {
        const plays = (playsByWeek.get(game.week) ?? []).filter(play => play.gameId === game.id);
        const statsByPlayId = statsByWeek.get(game.week) ?? new Map();
        const activeKeys = new Set<string>();
        const rows = await supabaseRest<Array<{ id: string; source_event_key: string | null; audit_action: string; correction_of_event_id: string | null }>>("b36_scoring_events", { query: { select: "id,source_event_key,audit_action,correction_of_event_id", source_game_id: q.eq(game.id) } });
        const reversedIds = new Set(rows.filter(row => row.audit_action === "REVERSAL" && row.correction_of_event_id).map(row => row.correction_of_event_id));
        for (const row of rows) { if (row.source_event_key && row.audit_action !== "REVERSAL" && !reversedIds.has(row.id)) activeKeys.add(row.source_event_key); }
        for (const school of [game.homeTeam, game.awayTeam]) {
          let roster = rosterCache.get(school);
          if (!roster) { roster = await getRoster(school, season); rosterCache.set(school, roster); }
          const schoolPlays = plays.filter((play, index) => play.offense === school && !isSupersededInterceptionPlay(play, plays[index + 1]));
          const candidates = schoolPlays.flatMap(play => mapLivePlayToCandidates({ play, stats: statsForPlay(statsByPlayId, play), roster: roster!, selectedSchoolPositions: selected, provisional: false }));
          for (const candidate of candidates) {
            if (!specialTeamsEventTypes.has(candidate.eventType)) continue;
            if (!draftedSchools.has(candidate.schoolName)) continue;
            if (activeKeys.has(candidate.sourceEventKey)) continue;
            const slot = selected.find(pick => pick.schoolName === candidate.schoolName && pick.position === candidate.position);
            if (!slot) continue;
            const rules = await getScoringRulesForEvent(candidate.eventType as never);
            const score = calculateEventScore(rules, { eventType: candidate.eventType as never, position: candidate.position, statValue: candidate.statValue, yardDistance: candidate.yardDistance });
            missing.push({ gameId: game.id, game: `${game.awayTeam} at ${game.homeTeam}`, owner: slot.ownerName, school: candidate.schoolName, position: candidate.position, eventType: candidate.eventType, points: score.points, note: candidate.note, key: candidate.sourceEventKey });
          }
        }
      }
      return { season, startDate: input.startDate, endDate: input.endDate, gamesChecked: games.length, missing };
    }),
    // One-time diagnostic: does getLeagueSnapshot()'s own public "events" array contain duplicate
    // rows for a given school+position+week? Bypasses any client rendering entirely to settle
    // whether a reported doubled total is a server-side data issue or a front-end rendering issue.
    // One-time migration: this morning's K/ST -> K/DST split only relabeled the position COLUMN;
    // it never moved historical rows. Any special-teams event scored BEFORE the split (blocked
    // kicks, return TDs, special-teams safeties) is still physically attached to whichever slot used
    // to be the combined "K/ST" unit - which the rename turned into a plain "K" slot - even though
    // these event types now belong exclusively to DST. Point values are identical for K vs DST on
    // every one of these event types (only positionScope moved, not the flat points), so this is a
    // pure re-pointing of draft_slot_id - no point recalculation needed. Dry-run by default.
    // Season-wide check for drafted school names that don't match CFBD's schedule AT ALL - not
    // just casing (that's already handled by normalizeSchoolForComparison), but genuinely different
    // strings (e.g. "Louisiana State University" drafted while CFBD's schedule only ever calls it
    // "LSU"). A pure-casing mismatch still scores correctly today; a genuine name mismatch never
    // will, since no normalization can bridge two unrelated strings. Read-only.
    // Search the FULL season schedule (not just early weeks) for team names matching a substring.
    // Sweep for completed, drafted-relevant games with ZERO scoring events at all - the signature
    // of a game that finished during a window when automation was broken (like today's incident)
    // and, being already "completed"/settled, will never automatically get a first pass now that
    // automation is healthy again. Read-only.
    // Sweep for the exact bug found in the Ole Miss game: a live-detected entry and its official
    // confirmation both still active for the same (game, slot, event type) - meaning the live entry
    // was never reversed once the official one landed. Groups active ENTRY rows and flags any group
    // containing both a cfbd-live-detection row and a cfbd-live-refresh/cfbd-final-reconciliation
    // row simultaneously. Read-only.
    // Sweep for the exact bug found in the NSU/Norfolk State game: a team-level defensive/special-
    // teams event (sack, turnover, defensive touchdown, blocked kick) credited twice for the SAME
    // play - once via an athlete-ID-suffixed key (CFBD's structured stats, available on an earlier
    // tick) and once via the ":unit" text-based fallback (fired on a later tick when stats came back
    // incomplete). These have genuinely different keys, so the existing exact-key duplicate check
    // never catches them. Groups active ENTRY rows by (game, play ID, event type) and flags any group
    // with more than one row. Read-only.
    debugPerPlayDuplicateCredits: adminProcedure.query(async () => {
      const perPlaySingleCreditTypes = new Set(["SACK", "DEFENSIVE_TURNOVER", "DEFENSIVE_TOUCHDOWN", "BLOCKED_PUNT", "BLOCKED_FIELD_GOAL", "SPECIAL_TEAMS_SAFETY", "KICK_RETURN_TOUCHDOWN", "PUNT_RETURN_TOUCHDOWN", "BLOCKED_KICK_RETURN_TOUCHDOWN", "OTHER_SPECIAL_TEAMS_TOUCHDOWN"]);
      const eventRows = await supabaseRestAll<{ id: string; source_game_id: number | null; draft_slot_id: string; event_type: string; audit_action: string; recorded_by_open_id: string; correction_of_event_id: string | null; computed_points: number; source_event_key: string | null }>("b36_scoring_events", { query: { select: "id,source_game_id,draft_slot_id,event_type,audit_action,recorded_by_open_id,correction_of_event_id,computed_points,source_event_key", order: "created_at.asc" } });
      const reversedIds = new Set(eventRows.filter(row => row.audit_action === "REVERSAL" && row.correction_of_event_id).map(row => row.correction_of_event_id));
      const activeEntries = eventRows.filter(row => row.audit_action === "ENTRY" && !reversedIds.has(row.id) && perPlaySingleCreditTypes.has(row.event_type) && row.source_event_key);
      const groups = new Map<string, typeof activeEntries>();
      for (const row of activeEntries) {
        const playId = row.source_event_key!.split(":")[0];
        const key = `${playId}:${row.event_type}`;
        groups.set(key, [...(groups.get(key) ?? []), row]);
      }
      const slots = await supabaseRestAll<{ id: string; school_name: string | null; position: string; owner_id: string }>("b36_draft_slots", { query: { select: "id,school_name,position,owner_id", order: "id.asc" } });
      const owners = await supabaseRestAll<{ id: string; team_name: string }>("b36_owners", { query: { select: "id,team_name", order: "id.asc" } });
      const slotById = new Map(slots.map(slot => [slot.id, slot]));
      const ownerNameById = new Map(owners.map(owner => [owner.id, owner.team_name]));
      const flagged: Array<{ playId: string; eventType: string; school: string; position: string; owner: string; rows: Array<{ id: string; key: string | null; points: number; source: string }> }> = [];
      for (const rows of Array.from(groups.values())) {
        if (rows.length < 2) continue;
        const slot = slotById.get(rows[0].draft_slot_id);
        const [playId, eventType] = [rows[0].source_event_key!.split(":")[0], rows[0].event_type];
        flagged.push({ playId, eventType, school: slot?.school_name ?? "Unknown", position: slot?.position ?? "?", owner: slot ? (ownerNameById.get(slot.owner_id) ?? "Unknown") : "Unknown", rows: rows.map(row => ({ id: row.id, key: row.source_event_key, points: row.computed_points, source: row.recorded_by_open_id })) });
      }
      return { totalEventRows: eventRows.length, flaggedGroupCount: flagged.length, flagged };
    }),
    debugUnreversedLiveDuplicates: adminProcedure.query(async () => {
      const eventRows = await supabaseRestAll<{ id: string; source_game_id: number | null; draft_slot_id: string; event_type: string; audit_action: string; recorded_by_open_id: string; correction_of_event_id: string | null; computed_points: number; source_event_key: string | null }>("b36_scoring_events", { query: { select: "id,source_game_id,draft_slot_id,event_type,audit_action,recorded_by_open_id,correction_of_event_id,computed_points,source_event_key", order: "created_at.asc" } });
      const reversedIds = new Set(eventRows.filter(row => row.audit_action === "REVERSAL" && row.correction_of_event_id).map(row => row.correction_of_event_id));
      const activeEntries = eventRows.filter(row => row.audit_action === "ENTRY" && !reversedIds.has(row.id));
      const groups = new Map<string, typeof activeEntries>();
      for (const row of activeEntries) {
        const key = `${row.source_game_id}:${row.draft_slot_id}:${row.event_type}`;
        groups.set(key, [...(groups.get(key) ?? []), row]);
      }
      const slots = await supabaseRestAll<{ id: string; school_name: string | null; position: string; owner_id: string }>("b36_draft_slots", { query: { select: "id,school_name,position,owner_id", order: "id.asc" } });
      const owners = await supabaseRestAll<{ id: string; team_name: string }>("b36_owners", { query: { select: "id,team_name", order: "id.asc" } });
      const slotById = new Map(slots.map(slot => [slot.id, slot]));
      const ownerNameById = new Map(owners.map(owner => [owner.id, owner.team_name]));
      const flagged: Array<{ gameId: number | null; school: string; position: string; owner: string; eventType: string; rows: Array<{ id: string; source: string; points: number; key: string | null }> }> = [];
      for (const [groupKey, rows] of Array.from(groups.entries())) {
        const hasLive = rows.some(row => row.recorded_by_open_id === "cfbd-live-detection");
        const hasOfficial = rows.some(row => row.recorded_by_open_id === "cfbd-live-refresh" || row.recorded_by_open_id === "cfbd-final-reconciliation");
        if (!hasLive || !hasOfficial) continue;
        const [gameIdStr, slotId, eventType] = groupKey.split(":");
        const slot = slotById.get(slotId);
        flagged.push({ gameId: gameIdStr === "null" ? null : Number(gameIdStr), school: slot?.school_name ?? "Unknown", position: slot?.position ?? "?", owner: slot ? (ownerNameById.get(slot.owner_id) ?? "Unknown") : "Unknown", eventType, rows: rows.map(row => ({ id: row.id, source: row.recorded_by_open_id, points: row.computed_points, key: row.source_event_key })) });
      }
      return { totalEventRows: eventRows.length, flaggedGroupCount: flagged.length, flagged };
    }),
    debugUnprocessedGames: adminProcedure.query(async () => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      const [schedule, slots, eventRows] = await Promise.all([
        getRegularSeasonGames(season),
        supabaseRestAll<{ school_name: string | null }>("b36_draft_slots", { query: { select: "school_name", school_name: "not.is.null", order: "id.asc" } }),
        supabaseRestAll<{ source_game_id: number | null }>("b36_scoring_events", { query: { select: "source_game_id", order: "created_at.asc" } }),
      ]);
      const normalize = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");
      const draftedSchools = new Set(slots.map(slot => normalize(slot.school_name as string)));
      const gamesWithEvents = new Set(eventRows.map(row => row.source_game_id).filter((id): id is number => id !== null));
      const relevantCompletedGames = schedule.filter(game => game.completed && (draftedSchools.has(normalize(game.homeTeam)) || draftedSchools.has(normalize(game.awayTeam))));
      const unprocessed = relevantCompletedGames.filter(game => !gamesWithEvents.has(game.id));
      return { season, relevantCompletedGameCount: relevantCompletedGames.length, unprocessedCount: unprocessed.length, unprocessed: unprocessed.map(game => ({ id: game.id, homeTeam: game.homeTeam, awayTeam: game.awayTeam, week: game.week, startDate: game.startDate })) };
    }),
    debugScheduleTeamSearch: adminProcedure.input(z.object({ search: z.string() })).query(async ({ input }) => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      const schedule = await getRegularSeasonGames(season);
      const matcher = input.search.toLowerCase();
      const names = new Set(schedule.flatMap(game => [game.homeTeam, game.awayTeam]).filter(name => name.toLowerCase().includes(matcher)));
      return { matches: Array.from(names) };
    }),
    // Find a game by both teams' names, regardless of date - debugScoreboardMatch only covers a
    // recent/current window, so older completed games (any week, not just the latest) need this.
    debugFindGameByTeams: adminProcedure.input(z.object({ teamA: z.string(), teamB: z.string() })).query(async ({ input }) => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      const schedule = await getRegularSeasonGames(season);
      const a = input.teamA.toLowerCase();
      const b = input.teamB.toLowerCase();
      const matches = schedule.filter(game => {
        const home = game.homeTeam.toLowerCase();
        const away = game.awayTeam.toLowerCase();
        return (home.includes(a) && away.includes(b)) || (home.includes(b) && away.includes(a));
      });
      return { matches: matches.map(game => ({ id: game.id, homeTeam: game.homeTeam, awayTeam: game.awayTeam, week: game.week, completed: game.completed, startDate: game.startDate })) };
    }),
    // One-shot diagnostic for "why didn't a DST get its shutout credit": finds the school's most
    // relevant completed game (optionally disambiguated by week or opponent), reproduces the exact
    // finalShutoutCandidates() check the automation runs, and reports the game's own week-lock and
    // per-game "settled" status - since a locked/settled game is permanently skipped by future
    // automation ticks regardless of what candidates it would generate today.
    debugShutoutCheck: adminProcedure.input(z.object({ school: z.string(), week: z.number().optional(), opponent: z.string().optional() })).query(async ({ input }) => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      const [schedule, snapshot] = await Promise.all([getRegularSeasonGames(season), getLeagueSnapshot()]);
      const normalize = normalizeSchoolForComparison;
      const target = normalize(input.school);
      let candidates = schedule.filter(game => (normalize(game.homeTeam) === target || normalize(game.awayTeam) === target) && game.seasonType.toLowerCase() === SEASON_TYPE);
      if (input.week !== undefined) candidates = candidates.filter(game => resolveB36WeekNumber(game) === input.week);
      if (input.opponent) { const opp = normalize(input.opponent); candidates = candidates.filter(game => normalize(game.homeTeam) === opp || normalize(game.awayTeam) === opp); }
      const selectedSchoolPositions = snapshot.owners.flatMap(owner => owner.picks.map(pick => ({ schoolName: pick.schoolName, position: pick.position as LivePosition, draftSlotId: pick.id, ownerName: owner.teamName })));
      const lockedWeekNumbers = new Set(snapshot.weeks.filter(week => week.status === "FINAL").map(week => week.weekNumber));
      const results = await Promise.all(candidates.map(async game => {
        const b36Week = resolveB36WeekNumber(game);
        const shutoutCandidates = finalShutoutCandidates({ game, selectedSchoolPositions: selectedSchoolPositions.map(s => ({ schoolName: s.schoolName, position: s.position })), provisional: !game.completed });
        const eventRows = await supabaseRest<Array<{ id: string; source_event_key: string | null; event_type: string; draft_slot_id: string; computed_points: number; audit_action: string; is_provisional: boolean; recorded_by_open_id: string }>>("b36_scoring_events", { query: { select: "id,source_event_key,event_type,draft_slot_id,computed_points,audit_action,is_provisional,recorded_by_open_id", source_game_id: q.eq(game.id) } });
        const settled = lockedWeekNumbers.has(game.week) && game.completed && eventRows.some(row => row.audit_action === "ENTRY" && !row.is_provisional);
        const homeSlot = selectedSchoolPositions.find(s => normalize(s.schoolName) === normalize(game.homeTeam) && s.position === "DST");
        const awaySlot = selectedSchoolPositions.find(s => normalize(s.schoolName) === normalize(game.awayTeam) && s.position === "DST");
        return {
          gameId: game.id, homeTeam: game.homeTeam, awayTeam: game.awayTeam, cfbdWeek: game.week, b36Week, completed: game.completed,
          homePoints: game.homePoints ?? null, awayPoints: game.awayPoints ?? null,
          homeDstOwner: homeSlot?.ownerName ?? null, awayDstOwner: awaySlot?.ownerName ?? null,
          weekLocked: lockedWeekNumbers.has(b36Week), gameSettled: settled,
          shutoutCandidatesWouldGenerateNow: shutoutCandidates,
          existingEventsForGame: eventRows,
          existingShutoutEvent: eventRows.find(row => row.event_type === "SHUTOUT") ?? null,
        };
      }));
      return { season, school: input.school, matchCount: results.length, games: results };
    }),
    debugSchoolNameMismatches: adminProcedure.query(async () => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      const schedule = await getRegularSeasonGames(season);
      const normalize = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");
      const scheduleTeamNames = new Set(schedule.flatMap(game => [game.homeTeam, game.awayTeam]));
      const scheduleTeamNamesNormalized = new Map<string, string>();
      for (const name of Array.from(scheduleTeamNames)) if (!scheduleTeamNamesNormalized.has(normalize(name))) scheduleTeamNamesNormalized.set(normalize(name), name);
      const slots = await supabaseRestAll<{ id: string; school_name: string | null; position: string; owner_id: string }>("b36_draft_slots", { query: { select: "id,school_name,position,owner_id", school_name: "not.is.null", order: "id.asc" } });
      const owners = await supabaseRestAll<{ id: string; team_name: string }>("b36_owners", { query: { select: "id,team_name", order: "id.asc" } });
      const ownerNameById = new Map(owners.map(owner => [owner.id, owner.team_name]));
      const distinctSchools = Array.from(new Set(slots.map(slot => slot.school_name as string)));
      const exactMismatches: Array<{ school: string; normalizedMatchInSchedule: string | null; affectedSlots: Array<{ position: string; owner: string }> }> = [];
      const caseOnlyMismatches: Array<{ school: string; scheduleSpelling: string; affectedSlots: Array<{ position: string; owner: string }> }> = [];
      for (const school of distinctSchools) {
        if (scheduleTeamNames.has(school)) continue;
        const affectedSlots = slots.filter(slot => slot.school_name === school).map(slot => ({ position: slot.position, owner: ownerNameById.get(slot.owner_id) ?? "Unknown" }));
        const normalizedMatch = scheduleTeamNamesNormalized.get(normalize(school)) ?? null;
        if (normalizedMatch) caseOnlyMismatches.push({ school, scheduleSpelling: normalizedMatch, affectedSlots });
        else exactMismatches.push({ school, normalizedMatchInSchedule: normalizedMatch, affectedSlots });
      }
      return { season, distinctSchoolCount: distinctSchools.length, scheduleTeamCount: scheduleTeamNames.size, caseOnlyMismatches, exactMismatches };
    }),
    migrateSpecialTeamsEventsToDst: adminProcedure.input(z.object({ dryRun: z.boolean().default(true) })).mutation(async ({ input }) => {
      const dstOnlyEventTypes = ["BLOCKED_FIELD_GOAL", "BLOCKED_PUNT", "SPECIAL_TEAMS_SAFETY", "KICK_RETURN_TOUCHDOWN", "PUNT_RETURN_TOUCHDOWN", "BLOCKED_KICK_RETURN_TOUCHDOWN", "OTHER_SPECIAL_TEAMS_TOUCHDOWN"];
      const normalize = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");
      const slots = await supabaseRestAll<{ id: string; owner_id: string; school_name: string | null; position: string }>("b36_draft_slots", { query: { select: "id,owner_id,school_name,position", school_name: "not.is.null", order: "id.asc" } });
      const slotById = new Map(slots.map(slot => [slot.id, slot]));
      const dstSlotBySchool = new Map(slots.filter(slot => slot.position === "DST").map(slot => [normalize(slot.school_name as string), slot]));
      const events = await supabaseRestAll<{ id: string; event_type: string; draft_slot_id: string; source_event_key: string | null; computed_points: number }>("b36_scoring_events", { query: { select: "id,event_type,draft_slot_id,source_event_key,computed_points", event_type: `in.(${dstOnlyEventTypes.join(",")})`, order: "created_at.asc" } });
      const misfiled = events.filter(event => slotById.get(event.draft_slot_id)?.position === "K");
      const planned: Array<{ eventId: string; eventType: string; points: number; key: string | null; school: string; fromOwnerSlot: string; toOwnerSlot: string | null; resolvable: boolean }> = [];
      for (const event of misfiled) {
        const fromSlot = slotById.get(event.draft_slot_id)!;
        const toSlot = dstSlotBySchool.get(normalize(fromSlot.school_name as string));
        planned.push({ eventId: event.id, eventType: event.event_type, points: event.computed_points, key: event.source_event_key, school: fromSlot.school_name as string, fromOwnerSlot: fromSlot.id, toOwnerSlot: toSlot?.id ?? null, resolvable: Boolean(toSlot) });
      }
      let moved = 0;
      if (!input.dryRun) {
        for (const item of planned) {
          if (!item.resolvable || !item.toOwnerSlot) continue;
          await supabaseRest("b36_scoring_events", { method: "PATCH", query: { id: q.eq(item.eventId) }, body: { draft_slot_id: item.toOwnerSlot } });
          moved += 1;
        }
      }
      return { dryRun: input.dryRun, totalDstEventsFound: events.length, misfiledOnK: misfiled.length, moved, planned };
    }),
    debugEventDuplication: adminProcedure.input(z.object({ school: z.string(), position: z.string(), week: z.number() })).query(async ({ input }) => {
      const league = await getLeagueSnapshot();
      const matches = league.events.filter(event => event.schoolName === input.school && event.position === input.position && event.weekNumber === input.week);
      const keyCounts = new Map<string, number>();
      for (const event of matches) keyCounts.set(event.id, (keyCounts.get(event.id) ?? 0) + 1);
      return {
        totalEventCountInSnapshot: league.events.length,
        matchingRowCount: matches.length,
        duplicateIds: Array.from(keyCounts.entries()).filter(([, count]) => count > 1),
        rows: matches.map(event => ({ id: event.id, eventType: event.eventType, computedPoints: event.computedPoints, auditAction: event.auditAction, correctionOfEventId: event.correctionOfEventId })),
      };
    }),
    debugWeekSplit: adminProcedure.query(async () => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      const [schedule, snapshot] = await Promise.all([getRegularSeasonGames(season), getLeagueSnapshot()]);
      const week1Games = schedule.filter(game => game.week === 1);
      const gameIds = week1Games.map(game => game.id);
      const eventRows = gameIds.length ? await supabaseRestAll<{ source_game_id: number | null; week_id: string; audit_action: string }>("b36_scoring_events", { query: { select: "source_game_id,week_id,audit_action", source_game_id: `in.(${gameIds.join(",")})`, order: "id.asc" } }) : [];
      const weekIdToNumber = new Map(snapshot.weeks.map(week => [week.id, week.weekNumber]));
      const games = week1Games.map(game => {
        const b36Week = resolveB36WeekNumber(game);
        const rowsForGame = eventRows.filter(row => row.source_game_id === game.id && row.audit_action !== "REVERSAL");
        const currentWeekIds = Array.from(new Set(rowsForGame.map(row => row.week_id)));
        return { id: game.id, homeTeam: game.homeTeam, awayTeam: game.awayTeam, startDate: game.startDate, easternDate: new Date(game.startDate).toLocaleDateString("en-CA", { timeZone: "America/New_York" }), completed: game.completed, resolvedB36Week: b36Week, eventCount: rowsForGame.length, currentWeekIds, currentWeekNumbers: currentWeekIds.map(id => weekIdToNumber.get(id) ?? null) };
      });
      return {
        season,
        existingWeekRows: snapshot.weeks.map(week => ({ id: week.id, weekNumber: week.weekNumber })),
        totalWeek1Games: games.length,
        gamesNeedingWeek0: games.filter(game => game.resolvedB36Week === 0),
        gamesNeedingWeek0WithEvents: games.filter(game => game.resolvedB36Week === 0 && game.eventCount > 0),
        gamesRemainingInWeek1WithEvents: games.filter(game => game.resolvedB36Week === 1 && game.eventCount > 0),
      };
    }),
    // One-time diagnostic for the "0 games played" leaderboard bug: for every drafted slot with
    // points but gamesPlayed === 0, shows the EXACT raw school_name string (JSON-encoded so stray
    // whitespace/case/punctuation is visible) next to what's actually in b36_source_games for that
    // school, both via exact match and via the shared normalizer, to reveal precisely why the two
    // don't line up. Not on any scoring path.
    debugGamesPlayedMismatch: adminProcedure.query(async () => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      const [slots, sourceGames, eventRows] = await Promise.all([
        supabaseRestAll<{ id: string; owner_id: string; school_name: string | null; position: string }>("b36_draft_slots", { query: { select: "id,owner_id,school_name,position", school_name: "not.is.null", order: "id.asc" } }),
        supabaseRestAll<{ season: number; season_type: string; completed: boolean; home_team: string; away_team: string }>("b36_source_games", { query: { select: "season,season_type,completed,home_team,away_team", order: "cfbd_game_id.asc" } }),
        supabaseRestAll<{ draft_slot_id: string; computed_points: number; audit_action: string }>("b36_scoring_events", { query: { select: "draft_slot_id,computed_points,audit_action", order: "created_at.asc" } }),
      ]);
      const regularGames = sourceGames.filter(game => game.season === season && game.season_type.toLowerCase() === SEASON_TYPE);
      const pointsBySlot = new Map<string, number>();
      for (const row of eventRows) { if (row.audit_action === "REVERSAL") continue; pointsBySlot.set(row.draft_slot_id, (pointsBySlot.get(row.draft_slot_id) ?? 0) + row.computed_points); }
      const normalize = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");
      const results = slots.map(slot => {
        const school = slot.school_name as string;
        const exactGames = regularGames.filter(game => (game.home_team === school || game.away_team === school) && game.completed).length;
        const normalizedGames = regularGames.filter(game => (normalize(game.home_team) === normalize(school) || normalize(game.away_team) === normalize(school)) && game.completed).length;
        const matchingSourceTeamNames = Array.from(new Set(regularGames.filter(game => normalize(game.home_team) === normalize(school) || normalize(game.away_team) === normalize(school)).flatMap(game => [game.home_team, game.away_team]).filter(name => normalize(name) === normalize(school))));
        return { slotId: slot.id, position: slot.position, rawSchoolName: JSON.stringify(school), points: Math.round((pointsBySlot.get(slot.id) ?? 0) * 100) / 100, exactMatchGames: exactGames, normalizedMatchGames: normalizedGames, matchingSourceTeamNames, mismatch: exactGames !== normalizedGames };
      });
      return {
        season,
        totalSourceGames: sourceGames.length, regularSourceGames: regularGames.length,
        slotsWithPointsButZeroGames: results.filter(r => r.points > 0 && r.exactMatchGames === 0),
        slotsWhereNormalizedDiffersFromExact: results.filter(r => r.mismatch),
      };
    }),
    debugRosterSearch: adminProcedure.input(z.object({ school: z.string(), search: z.string().optional() })).query(async ({ input }) => {
      const season = (await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } }))[0]?.season ?? new Date().getFullYear();
      const roster = await getRoster(input.school, season);
      const filtered = input.search ? roster.filter(athlete => `${athlete.firstName ?? ""} ${athlete.lastName ?? ""}`.toLowerCase().includes(input.search!.toLowerCase())) : roster;
      return { rosterSize: roster.length, matches: filtered.map(athlete => ({ id: athlete.id, firstName: athlete.firstName, lastName: athlete.lastName, position: athlete.position })) };
    }),
    // One play, end to end: the raw CFBD play object, its player-stat rows, both rosters' name
    // matches against the text, the fumble-recovery reading, and the candidates the scorer produces
    // for the league's actual drafted slots. For the NCAA-audit leftovers that are logic rather than
    // CFBD data (a touchdown landing on the wrong position, a two-point pass not detected, a PAT on
    // the wrong team) this answers "why" in one call instead of a guess. Pass the CFBD week (b36
    // week 0 is CFBD week 1) and the play id as it appears in the ledger note; a live "9"-prefixed
    // id is looked up by its official id too. Also accepts the ledger's source_game_id to narrow.
    debugPlay: adminProcedure.input(z.object({ week: z.number().int().min(1).max(20), playId: z.union([z.string(), z.number()]), gameId: z.number().optional() })).query(async ({ input }) => {
      const season = (await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } }))[0]?.season;
      if (!season) throw new Error("No season configured.");
      const wanted = String(input.playId);
      const wantedIds = new Set([wanted, wanted.length >= 13 && wanted.startsWith("9") ? wanted.slice(1) : wanted]);
      const [plays, stats, league] = await Promise.all([getWeekPlays(season, input.week), getWeekPlayStats(season, input.week), getLeagueSnapshot()]);
      const play = plays.find(candidate => wantedIds.has(String(candidate.id)) && (!input.gameId || candidate.gameId === input.gameId));
      if (!play) return { found: false as const, season, week: input.week, playId: wanted, playsInWeek: plays.length, hint: "No play with that id in CFBD's final /plays feed for that week. A live-only id (13 digits starting with 9) that never got an official play means CFBD dropped or renumbered it." };
      const playStats = stats.filter(stat => String(stat.playId) === String(play.id));
      const [offenseRoster, defenseRoster] = await Promise.all([getRoster(play.offense, season), getRoster(play.defense, season)]);
      const selectedSchoolPositions = league.owners.flatMap(owner => owner.picks.map(pick => ({ schoolName: pick.schoolName, position: pick.position as LivePosition })));
      const draftedOnThisPlay = selectedSchoolPositions.filter(selection => [play.offense, play.defense].some(team => normalizeSchoolForComparison(team) === normalizeSchoolForComparison(selection.schoolName)));
      const normalizedText = normalizePlayText(play.playText);
      const beforeTouchdown = normalizedText.split(/touchdown/)[0] ?? normalizedText;
      return {
        found: true as const, season, week: input.week,
        play,
        playStats,
        rosterMentions: { [play.offense]: rosterMentionsInText(play.playText, offenseRoster), [play.defense]: rosterMentionsInText(play.playText, defenseRoster) },
        rosterSizes: { [play.offense]: offenseRoster.length, [play.defense]: defenseRoster.length },
        fumbleRecovery: fumbleRecoveryFromText({ normalizedText: beforeTouchdown, offense: play.offense, defense: play.defense, possessingSchool: play.offense }),
        draftedOnThisPlay,
        candidates: mapLivePlayToCandidates({ play, stats: playStats, roster: offenseRoster, selectedSchoolPositions, provisional: false }),
        candidatesIfEverythingDrafted: mapLivePlayToCandidates({ play, stats: playStats, roster: offenseRoster, selectedSchoolPositions: [play.offense, play.defense].flatMap(team => (["QB", "RB", "WR", "TE", "K", "DST"] as LivePosition[]).map(position => ({ schoolName: team, position }))), provisional: false }),
      };
    }),
    debugLivePlays: adminProcedure.input(z.object({ gameId: z.number() })).query(({ input }) => getLivePlays(input.gameId)),
    debugLiveCandidates: adminProcedure.input(z.object({ gameId: z.number(), school: z.string() })).query(async ({ input }) => {
      const [live, league] = await Promise.all([getLivePlays(input.gameId), getLeagueSnapshot()]);
      const selectedSchoolPositions = league.owners.flatMap(owner => owner.picks.map(pick => ({ schoolName: pick.schoolName, position: pick.position as never })));
      const roster = await getRoster(input.school, (await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } }))[0]?.season ?? new Date().getFullYear());
      const legacyPlays = adaptLiveGameToLegacyPlays(input.gameId, live);
      const schoolPlays = legacyPlays.filter(play => play.offense === input.school);
      const candidates = schoolPlays.flatMap(play => mapLivePlayToCandidates({ play, stats: [], roster, selectedSchoolPositions, provisional: true }));
      return { totalLegacyPlays: legacyPlays.length, schoolPlays: schoolPlays.length, scoringPlays: schoolPlays.filter(p => p.scoring), rosterSize: roster.length, rosterSample: roster.slice(0, 3), candidates };
    }),
    debugFinalCandidates: adminProcedure.input(z.object({ gameId: z.number(), school: z.string(), week: z.number() })).query(async ({ input }) => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      const [plays, stats, league] = await Promise.all([getWeekPlays(season, input.week), getWeekPlayStats(season, input.week), getLeagueSnapshot()]);
      const selectedSchoolPositions = league.owners.flatMap(owner => owner.picks.map(pick => ({ schoolName: pick.schoolName, position: pick.position as never })));
      const roster = await getRoster(input.school, season);
      const gamePlays = plays.filter(play => play.gameId === input.gameId);
      const statsByPlayId = indexPlayStatsByPlayId(stats);
      const schoolPlays = gamePlays.filter((play, index) => play.offense === input.school && !isSupersededInterceptionPlay(play, gamePlays[index + 1]));
      const candidates = schoolPlays.flatMap(play => mapLivePlayToCandidates({ play, stats: statsForPlay(statsByPlayId, play), roster, selectedSchoolPositions, provisional: false }));
      const storedEvents = await supabaseRest<Array<Record<string, unknown>>>("b36_scoring_events", { query: { select: "*", source_game_id: `eq.${input.gameId}`, order: "created_at.asc" } });
      return { totalGamePlays: gamePlays.length, schoolPlays: schoolPlays.length, defensivePlays: gamePlays.filter(play => play.defense === input.school).length, statsForGame: stats.filter(stat => gamePlays.some(play => play.id === stat.playId)).length, candidates, storedEvents };
    }),
    debugScoreboardMatch: adminProcedure.query(async () => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      const [schedule, scoreboard, league] = await Promise.all([getRegularSeasonGames(season), getLiveScoreboard(), getLeagueSnapshot()]);
      const drafted = Array.from(new Set(league.owners.flatMap(owner => owner.picks.map(pick => pick.schoolName))));
      const locked = league.weeks.filter(week => week.status === "FINAL").map(week => week.weekNumber);
      const rows = scoreboard.map(game => {
        const source = schedule.find(item => item.id === game.id);
        const home = game.homeTeam?.name ?? null, away = game.awayTeam?.name ?? null;
        const draftedMatch = drafted.filter(school => school === home || school === away);
        return { id: game.id, home, away, status: game.status ?? null, inSchedule: Boolean(source), scheduleWeek: source?.week ?? null, scheduleHome: source?.homeTeam ?? null, scheduleAway: source?.awayTeam ?? null, draftedMatch, lockedOut: source ? locked.includes(source.week) : null };
      });
      return { season, scoreboardCount: scoreboard.length, inSchedule: rows.filter(row => row.inSchedule).length, draftedByScoreboardName: rows.filter(row => row.draftedMatch.length).length, draftedBySchedule: rows.filter(row => row.inSchedule && drafted.some(school => school === row.scheduleHome || school === row.scheduleAway)).length, lockedWeeks: locked, draftedSchools: drafted, games: rows };
    }),
    // One-time backfill: apply the box-score fumbles-lost logic to games that completed before it
    // shipped (Aug 29 / Sep 3 slates). Bypasses the settled-game lock on purpose; dryRun (default)
    // only reports what would be written.
    backfillBoxScoreFumbles: adminProcedure.input(z.object({ week: z.number().int().min(1), dryRun: z.boolean().default(true) })).mutation(async ({ input }) => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      const [schedule, snapshot] = await Promise.all([getRegularSeasonGames(season), getLeagueSnapshot()]);
      const selected = snapshot.owners.flatMap(owner => owner.picks.map(pick => ({ schoolName: pick.schoolName, position: pick.position as LivePosition, draftSlotId: pick.id, ownerName: owner.teamName })));
      const games = schedule.filter(game => game.week === input.week && game.completed && [game.homeTeam, game.awayTeam].some(team => selected.some(pick => pick.schoolName === team)));
      const gameIds = games.map(game => game.id);
      const rows = gameIds.length ? await supabaseRestAll<{ source_event_key: string | null; source_game_id: number | null; audit_action: string; draft_slot_id: string; event_type: string; stat_value: number }>("b36_scoring_events", { query: { select: "source_event_key,source_game_id,audit_action,draft_slot_id,event_type,stat_value", source_game_id: `in.(${gameIds.join(",")})`, order: "id.asc" } }) : [];
      const reversed = new Set(rows.filter(row => row.audit_action === "REVERSAL" && row.source_event_key).map(row => row.source_event_key));
      const known = new Set(rows.filter(row => row.source_event_key && row.audit_action !== "REVERSAL").map(row => row.source_event_key));
      const planned: Array<{ gameId: number; game: string; owner: string; school: string; position: string; fumblesLost: number; points: number; note: string; key: string; status: string }> = [];
      const unavailable: Array<{ gameId: number; school: string }> = [];
      const diagnostics: Array<Record<string, unknown>> = [];
      for (const game of games) {
        const gameWeekRow = snapshot.weeks.find(week => week.weekNumber === resolveB36WeekNumber(game));
        if (!gameWeekRow) throw new Error(`No scoring week row for b36 week ${resolveB36WeekNumber(game)} (game ${game.id}).`);
        for (const school of [game.homeTeam, game.awayTeam]) {
          if (!selected.some(pick => pick.schoolName === school)) continue;
          const box = (await getGamePlayerStats(season, input.week, school)).find(entry => entry.id === game.id);
          const alreadyWrittenBySlot = new Map<LivePosition, number>();
          for (const row of rows) {
            if (row.source_game_id !== game.id || row.event_type !== "FUMBLE_LOST" || row.audit_action !== "ENTRY" || !row.source_event_key || row.source_event_key.endsWith(":box") || reversed.has(`${row.source_event_key}:reversal`)) continue;
            const slot = selected.find(pick => pick.draftSlotId === row.draft_slot_id && pick.schoolName === school);
            if (slot) alreadyWrittenBySlot.set(slot.position, (alreadyWrittenBySlot.get(slot.position) ?? 0) + row.stat_value);
          }
          const roster = await getRoster(school, season);
          const boxGames = await getGamePlayerStats(season, input.week, school);
          const lostType = box?.teams.find(team => team.team === school)?.categories.find(category => category.name === "fumbles")?.types.find(type => type.name === "LOST");
          diagnostics.push({
            gameId: game.id, school, boxGameFound: Boolean(box), boxGameIdsReturned: boxGames.map(entry => entry.id), boxTeamNames: box?.teams.map(team => team.team) ?? [], fumblesCategoryFound: Boolean(lostType), rosterSize: roster.length,
            lostAthletes: (lostType?.athletes ?? []).filter(athlete => Number(athlete.stat) > 0).map(athlete => { const rosterEntry = matchBoxAthleteToRoster(athlete, roster); return { id: athlete.id, name: athlete.name.trim(), lost: Number(athlete.stat), rosterPosition: rosterEntry?.position ?? null, inRoster: Boolean(rosterEntry), matchedRosterId: rosterEntry ? String(rosterEntry.id) : null, sampleRosterId: roster[0] ? `${String(roster[0].id)} (${typeof roster[0].id})` : null, draftedAtThatPosition: Boolean(rosterEntry?.position && selected.some(pick => pick.schoolName === school && pick.position === (({ QB: "QB", RB: "RB", FB: "RB", WR: "WR", TE: "TE" } as Record<string, string>)[String(rosterEntry.position).toUpperCase()] ?? ""))) }; }),
          });
          const result = boxScoreFumbleCandidates({ gameId: game.id, school, box, roster, selectedSchoolPositions: selected, alreadyWrittenBySlot });
          if (!result.available) { unavailable.push({ gameId: game.id, school }); continue; }
          for (const candidate of result.candidates) {
            const slot = selected.find(pick => pick.schoolName === candidate.schoolName && pick.position === candidate.position);
            if (!slot) continue;
            const rules = await getScoringRulesForEvent(candidate.eventType as never);
            const score = calculateEventScore(rules, { eventType: candidate.eventType as never, position: candidate.position, statValue: candidate.statValue, yardDistance: candidate.yardDistance });
            const status = known.has(candidate.sourceEventKey) ? "already-present" : input.dryRun ? "would-insert" : "inserted";
            planned.push({ gameId: game.id, game: `${game.awayTeam} at ${game.homeTeam}`, owner: slot.ownerName, school, position: candidate.position, fumblesLost: candidate.statValue, points: score.points, note: candidate.note, key: candidate.sourceEventKey, status });
            if (status !== "inserted") continue;
            await supabaseRest("b36_scoring_events", { method: "POST", body: { week_id: gameWeekRow.id, draft_slot_id: slot.draftSlotId, event_type: candidate.eventType, stat_value: candidate.statValue, yard_distance: candidate.yardDistance, computed_points: score.points, note: `${candidate.note} (backfill)`, audit_action: "ENTRY", recorded_by_open_id: "cfbd-box-score-backfill", source_event_key: candidate.sourceEventKey, source_game_id: game.id, is_provisional: false } });
          }
        }
      }
      return { season, week: input.week, dryRun: input.dryRun, gamesChecked: games.length, planned, unavailable, diagnostics: diagnostics.filter(entry => (entry.lostAthletes as unknown[]).length > 0 || !entry.boxGameFound || !entry.fumblesCategoryFound) };
    }),
    // One-shot cleanup for a single completed game whose scoring events are stale because a code
    // fix landed AFTER the game finished. The normal automation's per-game reconciliation (the same
    // regenerate-from-final-data-and-diff logic this mirrors) would fix this on its own, but it never
    // runs again for a game that already has any non-provisional ENTRY - such a game is permanently
    // "settled" and dropped from relevantGames (see settledGameIds in gameday-refresh.ts), by design,
    // so it doesn't get re-litigated by an ordinary CFBD data hiccup. That protection is exactly what
    // stops a real bugfix from ever reaching an already-settled game's stale rows. This bypasses the
    // settled-game lock on purpose, for one named game, so a fix doesn't require reversing rows by
    // hand one at a time (real trigger: the Ole Miss/Charlotte DEFENSIVE_TOUCHDOWN overturned-call
    // bug - two stale provisional rows worth 27 points survived the code fix because the game had
    // already locked FINAL with an official BLOCKED_FIELD_GOAL entry sitting next to them).
    // dryRun (default) only reports what it would insert/correct/reverse.
    reconcileGameFromFinalData: adminProcedure.input(z.object({ gameId: z.number().int(), dryRun: z.boolean().default(true) })).mutation(async ({ input }) => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      const [schedule, snapshot] = await Promise.all([getRegularSeasonGames(season), getLeagueSnapshot()]);
      const game = schedule.find(item => item.id === input.gameId);
      if (!game) throw new Error(`Game ${input.gameId} not found in the ${season} schedule.`);
      if (!game.completed) throw new Error(`Game ${input.gameId} (${game.awayTeam} at ${game.homeTeam}) is not completed yet - this tool only reconciles finished games against final CFBD data.`);
      const selectedSchoolPositions = snapshot.owners.flatMap(owner => owner.picks.map(pick => ({ schoolName: pick.schoolName, position: pick.position as LivePosition, draftSlotId: pick.id, ownerName: owner.teamName })));
      const b36Week = resolveB36WeekNumber(game);
      const weekRow = snapshot.weeks.find(week => week.weekNumber === b36Week);
      if (!weekRow) throw new Error(`No scoring week row for b36 week ${b36Week} (game ${game.id}).`);
      const { planned, boxScoreUnavailableFor } = await reconcileGameAgainstFinalData({ game, schedule, season, weekRowId: weekRow.id, selectedSchoolPositions, dryRun: input.dryRun });
      return { gameId: game.id, game: `${game.awayTeam} at ${game.homeTeam}`, b36Week, dryRun: input.dryRun, boxScoreUnavailableFor, planned, netPointChange: planned.reduce((sum, item) => sum + item.points, 0) };
    }),
    // The systematic version of the above: instead of hunting down gameIds one at a time from an
    // audit report, reconcile every completed, drafted game in a b36 week in one call. Real trigger:
    // a week 2 audit against an independent stats source came back with 56 mismatched groups across
    // 215 - going game by game to find and fix each one doesn't scale, and most of these mismatches
    // are expected to be the same class of bug reconcileGameFromFinalData already fixes (stale data
    // from before a code fix landed), not new bugs. dryRun (default) reports every game's planned
    // actions without writing anything, so the whole week's worth of changes can be reviewed at once
    // before applying. A residual mismatch against the external audit AFTER running this for real is
    // the useful signal - it means the discrepancy isn't one this system's own data can resolve (e.g.
    // CFBD's official feed itself disagrees with the external source), not a bug still to fix.
    // offset/limit let a full week be run in chunks - Vercel's 60s function timeout can't cover a
    // whole week of games in one sequential pass (each game does per-school getRoster and box-score
    // calls), confirmed in production: a real week-2 dryRun call 504'd. Games are sorted by id first
    // so chunk boundaries are stable across calls (CFBD's own game.id numbering, not schedule order,
    // which could reshuffle between requests). gamesTotal/nextOffset tell the caller whether more
    // chunks remain, so a client can loop `offset: nextOffset` until nextOffset is null.
    reconcileWeekFromFinalData: adminProcedure.input(z.object({ week: z.number().int().min(1), dryRun: z.boolean().default(true), offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(50).default(10) })).mutation(async ({ input }) => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      const [schedule, snapshot] = await Promise.all([getRegularSeasonGames(season), getLeagueSnapshot()]);
      const selectedSchoolPositions = snapshot.owners.flatMap(owner => owner.picks.map(pick => ({ schoolName: pick.schoolName, position: pick.position as LivePosition, draftSlotId: pick.id, ownerName: owner.teamName })));
      const weekRow = snapshot.weeks.find(week => week.weekNumber === input.week);
      if (!weekRow) throw new Error(`No scoring week row for b36 week ${input.week}.`);
      const allGames = schedule.filter(game => game.completed && resolveB36WeekNumber(game) === input.week && [game.homeTeam, game.awayTeam].some(team => selectedSchoolPositions.some(selection => normalizeSchoolForComparison(selection.schoolName) === normalizeSchoolForComparison(team)))).sort((a, b) => a.id - b.id);
      const games = allGames.slice(input.offset, input.offset + input.limit);
      const results: Array<{ gameId: number; game: string; boxScoreUnavailableFor: string[]; planned: Array<{ action: string; eventType: string; school: string; position: string; owner: string; points: number; note: string; key: string }>; netPointChange: number }> = [];
      // One game's data (e.g. a defensive-touchdown play CFBD's text can't be parsed for a return
      // distance, tripping calculateEventScore's "no active rule matches" guard) throwing used to 500
      // the whole chunk and stop the week-wide reconciliation cold - recreating, one level up, the
      // exact "can't go one at a time" problem this whole tool exists to solve. A single bad game is
      // now isolated and reported, so the rest of the week's games still get checked in the same call.
      const errors: Array<{ gameId: number; game: string; error: string }> = [];
      for (const game of games) {
        try {
          const { planned, boxScoreUnavailableFor } = await reconcileGameAgainstFinalData({ game, schedule, season, weekRowId: weekRow.id, selectedSchoolPositions, dryRun: input.dryRun });
          if (planned.length) results.push({ gameId: game.id, game: `${game.awayTeam} at ${game.homeTeam}`, boxScoreUnavailableFor, planned, netPointChange: planned.reduce((sum, item) => sum + item.points, 0) });
        } catch (error) {
          errors.push({ gameId: game.id, game: `${game.awayTeam} at ${game.homeTeam}`, error: error instanceof Error ? error.message : String(error) });
        }
      }
      const nextOffset = input.offset + games.length < allGames.length ? input.offset + games.length : null;
      return { week: input.week, dryRun: input.dryRun, gamesTotal: allGames.length, offset: input.offset, limit: input.limit, gamesChecked: games.length, nextOffset, gamesWithChanges: results.length, gamesWithErrors: errors.length, totalNetPointChange: results.reduce((sum, result) => sum + result.netPointChange, 0), results, errors };
    }),
    // Season-wide audit + insert-only apply, covering a real CALENDAR date range rather than a
    // CFBD week number (CFBD's "week 1" spans Aug 29 through Labor Day, so a week-number filter
    // would both over- and under-select depending on the exact dates wanted). Recomputes every
    // drafted slot's points from scratch using all of today's fixes (string-id roster/stat/play-id
    // matching, score-change special-teams attribution, hardened K/DST rules, box-score fumbles,
    // multi-letter name disambiguation) and classifies every difference from the stored ledger as
    // missing (safe to insert), extra (ledger has something current logic doesn't support), or
    // wrong-slot (same play, different credited slot/position). Only "missing" is ever written, and
    // only when dryRun is explicitly false.
    auditDateRange: adminProcedure.input(z.object({ startDate: z.string(), endDate: z.string(), dryRun: z.boolean().default(true) })).mutation(async ({ input }) => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      const [schedule, league] = await Promise.all([getRegularSeasonGames(season), getLeagueSnapshot()]);
      const start = new Date(input.startDate), end = new Date(input.endDate);
      end.setUTCHours(23, 59, 59, 999);
      const selected = league.owners.flatMap(owner => owner.picks.map(pick => ({ schoolName: pick.schoolName, position: pick.position as LivePosition, draftSlotId: pick.id, ownerName: owner.teamName })));
      const draftedSchools = new Set(selected.map(pick => pick.schoolName));
      const games = schedule.filter(game => {
        const played = new Date(game.startDate);
        return game.completed && played >= start && played <= end && (draftedSchools.has(game.homeTeam) || draftedSchools.has(game.awayTeam));
      });
      const weekNumbers = Array.from(new Set(games.map(game => game.week)));
      const playsByWeek = new Map<number, Awaited<ReturnType<typeof getWeekPlays>>>();
      const statsByWeek = new Map<number, PlayStatsIndex>();
      for (const week of weekNumbers) { playsByWeek.set(week, await getWeekPlays(season, week)); statsByWeek.set(week, indexPlayStatsByPlayId(await getWeekPlayStats(season, week))); }
      const weekRows = await supabaseRest<Array<{ id: string; week_number: number }>>("b36_scoring_weeks", { query: { select: "id,week_number" } });

      type Row = { gameId: number; game: string; date: string; owner: string; school: string; position: string; eventType: string; points: number; note: string; key: string; classification: "missing" | "already-present" };
      const missing: Row[] = []; const alreadyPresent: Row[] = [];
      const extra: Array<{ gameId: number; game: string; owner: string; school: string; position: string; eventType: string; points: number; key: string; recordedBy: string }> = [];
      const rosterCache = new Map<string, Awaited<ReturnType<typeof getRoster>>>();
      const boxCache = new Map<string, Awaited<ReturnType<typeof getGamePlayerStats>>>();

      for (const game of games) {
        const plays = (playsByWeek.get(game.week) ?? []).filter(play => play.gameId === game.id);
        const statsByPlayId = statsByWeek.get(game.week) ?? new Map();
        const officialBySlot = new Map<string, { points: number; keys: Set<string>; entries: Array<{ eventType: string; points: number; key: string; note: string }> }>();
        for (const school of [game.homeTeam, game.awayTeam]) {
          let roster = rosterCache.get(school);
          if (!roster) { roster = await getRoster(school, season); rosterCache.set(school, roster); }
          const schoolPlays = plays.filter((play, index) => play.offense === school && !isSupersededInterceptionPlay(play, plays[index + 1]));
          const candidates = schoolPlays.flatMap(play => mapLivePlayToCandidates({ play, stats: statsForPlay(statsByPlayId, play), roster: roster!, selectedSchoolPositions: selected, provisional: false }));
          // Fumbles lost from the box score, authoritative over any play-derived fumble candidate for a school where it's available.
          if (draftedSchools.has(school)) {
            const cacheKey = `${game.week}:${school}`;
            let box = boxCache.get(cacheKey);
            if (box === undefined) { box = await getGamePlayerStats(season, game.week, school); boxCache.set(cacheKey, box); }
            const gameBox = box.find(entry => entry.id === game.id);
            const fromBox = boxScoreFumbleCandidates({ gameId: game.id, school, box: gameBox, roster, selectedSchoolPositions: selected, alreadyWrittenBySlot: new Map() });
            if (fromBox.available) {
              for (let index = candidates.length - 1; index >= 0; index -= 1) if (candidates[index].eventType === "FUMBLE_LOST" && candidates[index].schoolName === school) candidates.splice(index, 1);
              candidates.push(...fromBox.candidates);
            }
          }
          for (const candidate of candidates) {
            if (!draftedSchools.has(candidate.schoolName)) continue;
            const rules = await getScoringRulesForEvent(candidate.eventType as never);
            const score = calculateEventScore(rules, { eventType: candidate.eventType as never, position: candidate.position, statValue: candidate.statValue, yardDistance: candidate.yardDistance });
            const slotKey = `${candidate.schoolName}:${candidate.position}`;
            const entry = officialBySlot.get(slotKey) ?? { points: 0, keys: new Set<string>(), entries: [] };
            entry.points += score.points; entry.keys.add(candidate.sourceEventKey); entry.entries.push({ eventType: candidate.eventType, points: score.points, key: candidate.sourceEventKey, note: candidate.note });
            officialBySlot.set(slotKey, entry);
          }
        }

        for (const slot of selected) {
          if (slot.schoolName !== game.homeTeam && slot.schoolName !== game.awayTeam) continue;
          const official = officialBySlot.get(`${slot.schoolName}:${slot.position}`) ?? { points: 0, keys: new Set<string>(), entries: [] };
          const stored = await supabaseRest<Array<{ id: string; event_type: string; computed_points: number; audit_action: string; source_event_key: string | null; source_game_id: number | null; recorded_by_open_id: string; correction_of_event_id: string | null }>>("b36_scoring_events", { query: { select: "id,event_type,computed_points,audit_action,source_event_key,source_game_id,recorded_by_open_id,correction_of_event_id", draft_slot_id: q.eq(slot.draftSlotId), source_game_id: q.eq(game.id) } });
          const reversedIds = new Set(stored.filter(row => row.audit_action === "REVERSAL" && row.correction_of_event_id).map(row => row.correction_of_event_id));
          const activeRows = stored.filter(row => row.audit_action !== "REVERSAL" && !reversedIds.has(row.id));
          const activeKeys = new Set(activeRows.filter(row => row.source_event_key).map(row => row.source_event_key as string));
          // A per-play key that isn't in the ledger does NOT automatically mean points are missing:
          // last night's emergency restoration wrote several games as single LUMP-SUM rows (keys like
          // "{gameId}:{POS}:regression-fix") that never match any individual play's key by design, but
          // already cover the correct total. Comparing raw keys here (the original approach) would
          // insert a second, fully redundant set of per-play points on top of an already-correct lump.
          // The net total already stored for this slot+game is checked FIRST; per-play rows are only
          // proposed for insertion when there is an actual, unexplained shortfall.
          const storedTotal = Math.round(activeRows.reduce((sum, row) => sum + row.computed_points, 0) * 100) / 100;
          const officialTotal = Math.round(official.points * 100) / 100;
          const shortfall = Math.round((officialTotal - storedTotal) * 100) / 100;
          const candidateEntries = official.entries.filter(entry => !activeKeys.has(entry.key));
          const candidateSum = Math.round(candidateEntries.reduce((sum, entry) => sum + entry.points, 0) * 100) / 100;
          for (const entry of official.entries) {
            if (activeKeys.has(entry.key)) { alreadyPresent.push({ gameId: game.id, game: `${game.awayTeam} at ${game.homeTeam}`, date: game.startDate, owner: slot.ownerName, school: slot.schoolName, position: slot.position, eventType: entry.eventType, points: entry.points, note: entry.note, key: entry.key, classification: "already-present" }); continue; }
            const row: Row = { gameId: game.id, game: `${game.awayTeam} at ${game.homeTeam}`, date: game.startDate, owner: slot.ownerName, school: slot.schoolName, position: slot.position, eventType: entry.eventType, points: entry.points, note: entry.note, key: entry.key, classification: "missing" };
            if (Math.abs(shortfall) < 0.01) {
              // Net total already matches official (almost always a legacy lump-sum row covering it) -
              // this specific key is genuinely new information but the points are already accounted
              // for, so it is NOT safe to insert. Recorded as already-present rather than dropped
              // silently, so the reasoning is visible if you want to look closer.
              alreadyPresent.push({ ...row, classification: "already-present", note: `${row.note} (already covered by existing total for this slot/game, not itemized identically)` });
            } else if (Math.abs(shortfall - candidateSum) < 0.01) {
              // Clean case: the shortfall exactly equals the sum of the not-yet-present plays. Safe
              // to insert all of them - nothing else in the ledger accounts for this gap.
              missing.push(row);
            } else {
              // Shortfall exists but doesn't cleanly match the candidate plays (partial lump coverage,
              // or a stored total that's already ahead in one place and short in another). Too
              // ambiguous to auto-insert; surfaced under extra for a manual look instead.
              extra.push({ gameId: game.id, game: `${game.awayTeam} at ${game.homeTeam}`, owner: slot.ownerName, school: slot.schoolName, position: slot.position, eventType: `NEEDS REVIEW: official ${officialTotal}, stored ${storedTotal}, candidate play ${entry.eventType} worth ${entry.points}`, points: shortfall, key: entry.key, recordedBy: "audit-ambiguous" });
            }
          }
          // Only flag stored rows as a genuine overage when the slot's net total actually exceeds
          // official (shortfall < 0) - a lump-sum row with an unmatched key is not "extra" by itself
          // when the totals already reconcile.
          if (shortfall < -0.01) {
            for (const row of activeRows) {
              if (row.source_event_key && official.keys.has(row.source_event_key)) continue;
              extra.push({ gameId: game.id, game: `${game.awayTeam} at ${game.homeTeam}`, owner: slot.ownerName, school: slot.schoolName, position: slot.position, eventType: row.event_type, points: row.computed_points, key: row.source_event_key ?? "(no key)", recordedBy: row.recorded_by_open_id });
            }
          }
        }
      }

      let inserted = 0;
      if (!input.dryRun) {
        for (const row of missing) {
          const matchingGame = games.find(game => game.id === row.gameId);
          const weekRow = matchingGame && weekRows.find(week => week.week_number === resolveB36WeekNumber(matchingGame));
          const slot = selected.find(pick => pick.ownerName === row.owner && pick.schoolName === row.school && pick.position === row.position);
          if (!weekRow || !slot) continue;
          await supabaseRest("b36_scoring_events", { method: "POST", body: { week_id: weekRow.id, draft_slot_id: slot.draftSlotId, event_type: row.eventType, stat_value: 1, yard_distance: null, computed_points: row.points, note: `${row.note} (season audit backfill)`, audit_action: "ENTRY", recorded_by_open_id: "cfbd-season-audit-backfill", source_event_key: row.key, source_game_id: row.gameId, is_provisional: false } });
          inserted += 1;
        }
      }

      const netByOwner = new Map<string, number>();
      for (const row of missing) netByOwner.set(row.owner, (netByOwner.get(row.owner) ?? 0) + row.points);
      return { season, startDate: input.startDate, endDate: input.endDate, dryRun: input.dryRun, gamesChecked: games.length, missing, alreadyPresentCount: alreadyPresent.length, extra, inserted, netPointsByOwner: Array.from(netByOwner.entries()).map(([owner, points]) => ({ owner, points })) };
    }),
    // offset/limit mirror reconcileWeekFromFinalData: games are sorted by CFBD id so page boundaries
    // are stable across calls, and nextOffset tells a client whether to keep looping. The default
    // limit covers a whole normal week in one call now that the per-play stats scan is indexed (see
    // below), but the escape hatch means this endpoint can never 504 its way into being unusable
    // again - a client just loops `offset: nextOffset` until it comes back null, with no code change.
    fullScoringAudit: adminProcedure.input(z.object({ week: z.number(), offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(50).default(50) })).query(async ({ input }) => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      const [schedule, plays, stats, league] = await Promise.all([getRegularSeasonGames(season), getWeekPlays(season, input.week), getWeekPlayStats(season, input.week), getLeagueSnapshot()]);
      // The third and, as it turned out, dominant cause of this endpoint's 504s - after the Supabase
      // per-slot N+1 and the sequential roster fetches were both fixed, it STILL timed out. Measured
      // at real week-2 scale, the per-play full scan of the week's stats array this replaces was
      // ~22s of CPU on its own (see indexPlayStatsByPlayId).
      const statsByPlayId = indexPlayStatsByPlayId(stats);
      const selectedSchoolPositions = league.owners.flatMap(owner => owner.picks.map(pick => ({ schoolName: pick.schoolName, position: pick.position as never, draftSlotId: pick.id, teamName: owner.teamName })));
      const draftedSchools = new Set(selectedSchoolPositions.map(s => s.schoolName));
      const allRelevantGames = schedule.filter(game => game.week === input.week && game.completed && (draftedSchools.has(game.homeTeam) || draftedSchools.has(game.awayTeam))).sort((a, b) => a.id - b.id);
      // Each drafted slot's official total comes entirely from its school's one game this week
      // (both sides of that game are processed together below), so paginating by game partitions
      // the slot comparison cleanly - no slot's total is split across pages.
      const relevantGames = allRelevantGames.slice(input.offset, input.offset + input.limit);
      const nextOffset = input.offset + relevantGames.length < allRelevantGames.length ? input.offset + relevantGames.length : null;

      // Compute the official point total per drafted (school, position) by checking BOTH sides of
      // every relevant game - offense credit from the school's own plays, defense credit from the
      // opponent's plays where this school was on defense. Checking only one side (a bug in an
      // earlier audit tool tonight) silently misses all defensive credit.
      //
      // Rosters were previously fetched SEQUENTIALLY, one awaited getRoster call at a time inside
      // this loop - with 20-30+ relevant games in a normal week (40-60+ distinct schools), that's
      // 40-60+ sequential CFBD round trips on top of everything else this endpoint does, which alone
      // is enough to blow Vercel's 60-second timeout even after batching the Supabase side below
      // (confirmed live: still 504'd after that fix alone). getRoster's cache also can't help on a
      // cold serverless instance, which this admin-only endpoint almost always hits. Fetching every
      // distinct school's roster with Promise.all first - the same pattern already used for this
      // exact reason in the main automation loop's weekly fan-out (see runGamedayRefresh above) -
      // turns that into one round of parallel requests instead of a long sequential chain.
      const distinctSchools = new Set<string>();
      for (const game of relevantGames) {
        if (!plays.some(play => play.gameId === game.id)) continue;
        distinctSchools.add(game.homeTeam);
        distinctSchools.add(game.awayTeam);
      }
      const rosterEntries = await Promise.all(Array.from(distinctSchools).map(async school => [school, await getRoster(school, season)] as const));
      const rosterBySchool = new Map(rosterEntries);
      const officialTotals = new Map<string, number>();
      for (const game of relevantGames) {
        const gamePlays = plays.filter(play => play.gameId === game.id);
        if (!gamePlays.length) continue;
        for (const school of [game.homeTeam, game.awayTeam]) {
          // Process every school's plays, even ones nobody drafted - a drafted team's DEFENSIVE
          // credit comes from the OPPONENT's offensive plays, so skipping an undrafted opponent
          // here would silently miss all defensive credit against them (the bug that caused this
          // audit to under-report USC's DEF total against non-drafted San José State).
          const roster = rosterBySchool.get(school) ?? [];
          const schoolPlays = gamePlays.filter((play, index) => play.offense === school && !isSupersededInterceptionPlay(play, gamePlays[index + 1]));
          const candidates = schoolPlays.flatMap(play => mapLivePlayToCandidates({ play, stats: statsForPlay(statsByPlayId, play), roster, selectedSchoolPositions, provisional: false }));
          for (const candidate of candidates) {
            const rules = await getScoringRulesForEvent(candidate.eventType as never);
            const score = calculateEventScore(rules, { eventType: candidate.eventType as never, position: candidate.position, statValue: candidate.statValue, yardDistance: candidate.yardDistance });
            const key = `${candidate.schoolName}:${candidate.position}`;
            officialTotals.set(key, (officialTotals.get(key) ?? 0) + score.points);
          }
        }
      }

      // Compare against what's actually stored for every drafted slot with a game this week.
      // Previously this issued TWO sequential Supabase round trips PER SLOT inside the loop below -
      // one refetching that slot's full event history, and one re-fetching the exact same
      // b36_scoring_weeks row (for input.week) on every single iteration, despite it never changing.
      // With 100+ drafted slots in a normal week that's 200+ sequential HTTP calls before this could
      // return - well past Vercel's 60-second function timeout (confirmed live: a plain week-2 call
      // 504'd). Hoisting the week lookup out of the loop and batching every slot's stored events into
      // one `in.(...)` query cuts this to two queries total, independent of slot count.
      const relevantSlots = selectedSchoolPositions.filter(slot => relevantGames.some(game => normalizeSchoolForComparison(game.homeTeam) === normalizeSchoolForComparison(slot.schoolName) || normalizeSchoolForComparison(game.awayTeam) === normalizeSchoolForComparison(slot.schoolName)));
      const weekRows = await supabaseRest<Array<{ id: string }>>("b36_scoring_weeks", { query: { select: "id", week_number: `eq.${input.week}` } });
      const weekId = weekRows[0]?.id;
      const relevantSlotIds = relevantSlots.map(slot => slot.draftSlotId);
      const storedQuery: Record<string, string> = { select: "computed_points,week_id,draft_slot_id", draft_slot_id: `in.(${relevantSlotIds.join(",")})` };
      // Matches the original per-slot fallback: if this week's row doesn't exist yet, fall back to
      // that slot's full (all-weeks) event history rather than filtering to a week_id that can't match.
      if (weekId) storedQuery.week_id = `eq.${weekId}`;
      // supabaseRestAll: this is a whole week's events across every relevant slot - past PostgREST's
      // silent 1000-row cap. The first batched version of this read used plain supabaseRest and
      // reported dozens of correct slots as "site: 0" because their rows fell past the cap.
      storedQuery.order = "id.asc";
      const storedRows = relevantSlotIds.length ? await supabaseRestAll<{ computed_points: number; week_id: string; draft_slot_id: string }>("b36_scoring_events", { query: storedQuery }) : [];
      const storedNetBySlot = new Map<string, number>();
      for (const row of storedRows) storedNetBySlot.set(row.draft_slot_id, (storedNetBySlot.get(row.draft_slot_id) ?? 0) + row.computed_points);
      const results: Array<Record<string, unknown>> = [];
      for (const slot of relevantSlots) {
        const storedNet = storedNetBySlot.get(slot.draftSlotId) ?? 0;
        const official = officialTotals.get(`${slot.schoolName}:${slot.position}`) ?? 0;
        if (Math.abs(official - storedNet) > 0.01) results.push({ owner: slot.teamName, school: slot.schoolName, position: slot.position, officialPoints: official, storedPoints: storedNet, difference: Math.round((official - storedNet) * 100) / 100 });
      }
      return { week: input.week, offset: input.offset, limit: input.limit, gamesTotal: allRelevantGames.length, nextOffset, checkedSlots: relevantSlots.length, gamesChecked: relevantGames.length, mismatches: results, gameTeamNames: relevantGames.map(game => ({ gameId: game.id, homeTeam: game.homeTeam, awayTeam: game.awayTeam, playCount: plays.filter(play => play.gameId === game.id).length })) };
    }),
    findLikelyDuplicateScoring: adminProcedure.query(async () => {
      // Targets the exact failure mode found tonight: a manual restoration entry for something
      // automation had missed, followed later by automation correctly detecting that same real
      // play on its own once the underlying bug was fixed - leaving both entries active and
      // double-counting. Flags any active (non-reversed) manual entry that shares a draft slot +
      // event type with another active, non-manual entry created afterward.
      const manualEntries = await supabaseRest<Array<{ id: string; draft_slot_id: string; event_type: string; computed_points: number; source_event_key: string | null; created_at: string; source_game_id: number | null }>>("b36_scoring_events", { query: { select: "id,draft_slot_id,event_type,computed_points,source_event_key,created_at,source_game_id", recorded_by_open_id: q.eq("manual-bugfix-restoration"), audit_action: q.eq("ENTRY") } });
      const results: Array<Record<string, unknown>> = [];
      for (const manual of manualEntries) {
        const allForSlot = await supabaseRest<Array<{ id: string; source_event_key: string | null; computed_points: number; recorded_by_open_id: string; created_at: string; audit_action: string; correction_of_event_id: string | null }>>("b36_scoring_events", { query: { select: "id,source_event_key,computed_points,recorded_by_open_id,created_at,audit_action,correction_of_event_id", draft_slot_id: q.eq(manual.draft_slot_id), event_type: q.eq(manual.event_type) } });
        // An entry only counts as a real duplicate if it's still net-active (its points weren't
        // later cancelled by a reversal) - a manual restoration of something that was wrongly
        // reversed is legitimate, not a duplicate, even though another "ENTRY" row exists for it.
        const reversedIds = new Set(allForSlot.filter(row => row.audit_action === "REVERSAL" && row.correction_of_event_id).map(row => row.correction_of_event_id));
        const others = allForSlot.filter(row => row.audit_action === "ENTRY" && row.recorded_by_open_id !== "manual-bugfix-restoration" && row.source_event_key !== manual.source_event_key && !reversedIds.has(row.id));
        if (others.length) results.push({ manualEntry: manual, possibleDuplicates: others });
      }
      return results;
    }),
    debugBulkDefKstCheck: adminProcedure.input(z.object({ week: z.number(), gameIds: z.array(z.number()) })).query(async ({ input }) => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      const [plays, stats, league] = await Promise.all([getWeekPlays(season, input.week), getWeekPlayStats(season, input.week), getLeagueSnapshot()]);
      const statsByPlayId = indexPlayStatsByPlayId(stats);
      const selectedSchoolPositions = league.owners.flatMap(owner => owner.picks.map(pick => ({ schoolName: pick.schoolName, position: pick.position as never, draftSlotId: pick.id, teamName: owner.teamName })));
      const results: Array<Record<string, unknown>> = [];
      for (const gameId of input.gameIds) {
        const gamePlays = plays.filter(play => play.gameId === gameId);
        if (!gamePlays.length) { results.push({ gameId, error: "No plays found for this game in the official feed yet." }); continue; }
        const schoolsInGame = Array.from(new Set(gamePlays.flatMap(play => [play.offense, play.defense])));
        for (const school of schoolsInGame) {
          const roster = await getRoster(school, season);
          const schoolPlays = gamePlays.filter((play, index) => play.offense === school && !isSupersededInterceptionPlay(play, gamePlays[index + 1]));
          const candidates = schoolPlays.flatMap(play => mapLivePlayToCandidates({ play, stats: statsForPlay(statsByPlayId, play), roster, selectedSchoolPositions, provisional: false }));
          for (const position of ["DST", "K"] as const) {
            const slot = selectedSchoolPositions.find(s => s.schoolName === school && s.position === position);
            if (!slot) continue;
            const relevant = candidates.filter(candidate => candidate.schoolName === school && candidate.position === position);
            const stored = await supabaseRest<Array<{ computed_points: number; event_type: string; audit_action: string; source_event_key: string | null; note: string | null }>>("b36_scoring_events", { query: { select: "computed_points,event_type,audit_action,source_event_key,note", draft_slot_id: `eq.${slot.draftSlotId}`, source_game_id: `eq.${gameId}` } });
            const storedNet = stored.reduce((sum, row) => sum + row.computed_points, 0);
            const officialKeys = new Set(relevant.map(c => c.sourceEventKey));
            const storedEntryKeys = new Set(stored.filter(row => row.audit_action === "ENTRY").map(row => row.source_event_key));
            const missing = relevant.filter(c => !storedEntryKeys.has(c.sourceEventKey));
            results.push({ gameId, school, position, owner: slot.teamName, officialCandidates: relevant.map(c => ({ eventType: c.eventType, key: c.sourceEventKey, note: c.note })), storedRowCount: stored.length, storedNetPoints: storedNet, missingFromDatabase: missing.map(c => ({ eventType: c.eventType, key: c.sourceEventKey })) });
          }
        }
      }
      return results;
    }),
    paymentStatus: adminProcedure.query(async () => {
      const rows = await supabaseRest<Array<{ id: string; team_name: string; display_name: string; is_paid: boolean; paid_at: string | null }>>("b36_owners", { query: { select: "id,team_name,display_name,is_paid,paid_at", order: "display_name.asc" } });
      return rows.map(row => ({ ownerId: row.id, teamName: row.team_name, displayName: row.display_name, isPaid: row.is_paid, paidAt: row.paid_at }));
    }),
    markOwnerPaid: adminProcedure.input(z.object({ ownerId: uuid })).mutation(async ({ ctx, input }) => {
      const now = new Date().toISOString();
      await supabaseRest("b36_owners", { method: "PATCH", query: { id: q.eq(input.ownerId) }, body: { is_paid: true, paid_at: now, paid_marked_by_open_id: ctx.user.openId } });
      await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "OWNER_MARKED_PAID", entity_type: "b36_owners", entity_id: input.ownerId } });
      return { success: true as const, paidAt: now };
    }),
    markOwnerUnpaid: adminProcedure.input(z.object({ ownerId: uuid })).mutation(async ({ ctx, input }) => {
      await supabaseRest("b36_owners", { method: "PATCH", query: { id: q.eq(input.ownerId) }, body: { is_paid: false, paid_at: null, paid_marked_by_open_id: null } });
      await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "OWNER_MARKED_UNPAID", entity_type: "b36_owners", entity_id: input.ownerId } });
      return { success: true as const };
    }),
    futureIdeas: adminProcedure.query(() => supabaseRest<Array<{ id: string; title: string; season: string; status: string; content: string; created_at: string; updated_at: string }>>("b36_future_ideas", { query: { select: "*", order: "created_at.desc" } })),
    createFutureIdea: adminProcedure.input(z.object({ title: z.string().trim().min(1).max(200), season: z.string().trim().min(1).max(20), content: z.string().trim().min(1).max(50000) })).mutation(async ({ ctx, input }) => {
      try {
        const now = new Date().toISOString();
        await supabaseRest("b36_future_ideas", { method: "POST", body: { title: input.title, season: input.season, content: input.content, status: "PROPOSED", created_by_open_id: ctx.user.openId, created_at: now, updated_at: now } });
        return { success: true as const };
      } catch (error) { asError(error); }
    }),
    updateFutureIdea: adminProcedure.input(z.object({ id: uuid, title: z.string().trim().min(1).max(200), season: z.string().trim().min(1).max(20), status: z.string().trim().min(1).max(30), content: z.string().trim().min(1).max(50000) })).mutation(async ({ input }) => {
      try {
        await supabaseRest("b36_future_ideas", { method: "PATCH", query: { id: q.eq(input.id) }, body: { title: input.title, season: input.season, status: input.status, content: input.content, updated_at: new Date().toISOString() } });
        return { success: true as const };
      } catch (error) { asError(error); }
    }),
    deleteFutureIdea: adminProcedure.input(z.object({ id: uuid })).mutation(async ({ input }) => {
      try {
        await supabaseRest("b36_future_ideas", { method: "DELETE", query: { id: q.eq(input.id) } });
        return { success: true as const };
      } catch (error) { asError(error); }
    }),
    ownerRegistrations: adminProcedure.query(() => supabaseRest<RegistrationRow[]>(registrationTable, { query: { select: "id,display_name,team_name,nickname,program_identity,inspiration,primary_color,accent_color,branding_notes,rivalry_preference,email,phone_e164,logo_key,logo_url,status,assigned_owner_id,review_note,created_at,reviewed_at", order: "created_at.desc" } })),
    reviewOwnerRegistration: adminProcedure.input(z.object({ registrationId: uuid, status: z.enum(["APPROVED", "DECLINED"]), ownerId: uuid.nullable(), reviewNote: z.string().trim().max(1000).nullable().optional() })).mutation(async ({ ctx, input }) => {
      try {
        const registrations = await supabaseRest<RegistrationRow[]>(registrationTable, { query: { select: "id,display_name,team_name,nickname,program_identity,inspiration,primary_color,accent_color,branding_notes,rivalry_preference,email,phone_e164,logo_key,logo_url,status,assigned_owner_id,review_note,created_at,reviewed_at", id: q.eq(input.registrationId), limit: "1" } });
        const registration = registrations[0];
        if (!registration) throw new Error("Registration not found.");
        if (registration.status !== "PENDING") throw new Error("This registration has already been reviewed.");
        if (input.status === "APPROVED") {
          if (!input.ownerId) throw new Error("Choose the program slot that this registration should claim.");
          const snapshot = await getLeagueSnapshot(); const owner = snapshot.owners.find(item => item.id === input.ownerId);
          if (!owner) throw new Error("Choose an existing 36 Football program slot.");
          const duplicateTeam = snapshot.owners.find(item => item.id !== owner.id && item.teamName.trim().toLowerCase() === registration.team_name.trim().toLowerCase());
          if (duplicateTeam) throw new Error("Another program already uses that team name.");
          await supabaseRest("b36_owners", { method: "PATCH", query: { id: q.eq(owner.id) }, body: { display_name: registration.display_name, team_name: registration.team_name, nickname: registration.nickname, program_identity: registration.program_identity, email: registration.email, logo_url: registration.logo_url, primary_color: registration.primary_color, accent_color: registration.accent_color, branding_notes: registration.branding_notes, rivalry_preference: registration.rivalry_preference } });
        }
        await supabaseRest(registrationTable, { method: "PATCH", query: { id: q.eq(registration.id) }, body: { status: input.status, assigned_owner_id: input.status === "APPROVED" ? input.ownerId : null, review_note: input.reviewNote ?? null, reviewed_by_open_id: ctx.user.openId, reviewed_at: new Date().toISOString(), updated_at: new Date().toISOString() } });
        await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: input.status === "APPROVED" ? "OWNER_REGISTRATION_APPROVED" : "OWNER_REGISTRATION_DECLINED", entity_type: registrationTable, entity_id: registration.id, detail: { owner_id: input.status === "APPROVED" ? input.ownerId : null } } });
        return { success: true as const };
      } catch (error) { asError(error); }
    }),
    resetOwnerPin: adminProcedure.input(z.object({ registrationId: uuid, newPin: z.string().min(4).max(12) })).mutation(async ({ ctx, input }) => {
      try {
        const registrations = await supabaseRest<RegistrationRow[]>(registrationTable, { query: { select: "id,display_name,team_name,email,assigned_owner_id,status", id: q.eq(input.registrationId), limit: "1" } });
        const registration = registrations[0];
        if (!registration) throw new Error("Registration not found.");
        if (registration.status !== "APPROVED" || !registration.assigned_owner_id) throw new Error("Only an approved owner registration can have its PIN reset.");
        const now = new Date().toISOString();
        await supabaseRest(registrationTable, { method: "PATCH", query: { id: q.eq(registration.id) }, body: { pin_hash: hashRegistrationPin(input.newPin), updated_at: now } });
        await supabaseRest("b36_owner_sessions", { method: "PATCH", query: { registration_id: q.eq(registration.id), revoked_at: q.isNull }, body: { revoked_at: now }, prefer: "return=minimal" });
        await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "OWNER_PIN_RESET", entity_type: "b36_owners", entity_id: registration.assigned_owner_id, detail: { registration_id: registration.id } } });
        return { success: true as const, teamName: registration.team_name, displayName: registration.display_name };
      } catch (error) { asError(error); }
    }),
    sendTestDraftSms: adminProcedure.input(z.object({ phone: z.string().trim().min(10).max(32) })).mutation(async ({ input }) => {
      try {
        const phone = normalizeRegistrationPhone(input.phone);
        const body = `🏈 36 Football — TEST: This is a test of the draft on-deck alert. When it's really your turn, you'll get a text with this same link: ${SITE_HOST}/my-draft`;
        const sid = await sendDraftSms(phone, body);
        return { success: true as const, sid };
      } catch (error) { asError(error); }
    }),
    sendBulkDraftSms: adminProcedure.input(z.object({ message: z.string().trim().min(1).max(1500) })).mutation(async ({ ctx, input }) => {
      try {
        const registrations = await supabaseRest<Array<{ id: string; display_name: string; team_name: string; phone_e164: string | null; assigned_owner_id: string | null }>>(registrationTable, { query: { select: "id,display_name,team_name,phone_e164,assigned_owner_id", status: q.eq("APPROVED") } });
        const recipients = registrations.filter(registration => registration.assigned_owner_id && registration.phone_e164);
        const results = await Promise.allSettled(recipients.map(recipient => sendDraftSms(recipient.phone_e164!, input.message)));
        const sent = results.filter(result => result.status === "fulfilled").length;
        const failed = results.length - sent;
        const skipped = registrations.length - recipients.length;
        await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "BULK_SMS_BLAST", entity_type: registrationTable, entity_id: null, detail: { sent, failed, skipped, totalApproved: registrations.length, messagePreview: input.message.slice(0, 120) } } });
        return { success: true as const, sent, failed, skipped };
      } catch (error) { asError(error); }
    }),
    initializeSixDivisions: adminProcedure.mutation(async ({ ctx }) => {
      const existing = await supabaseRest<Array<{ id: string }>>("b36_divisions", { query: { select: "id" } });
      if (existing.length) throw new TRPCError({ code: "CONFLICT", message: "Divisions are already configured." });
      await supabaseRest("b36_divisions", { method: "POST", body: Array.from({ length: DIVISION_COUNT }, (_, index) => ({ name: `Division ${index + 1}`, sort_order: index + 1 })) });
      const rules = await supabaseRest<Array<{ id: string }>>("b36_scoring_rules", { query: { select: "id" } });
      if (!rules.length) await supabaseRest("b36_scoring_rules", { method: "POST", body: yearOneRules.map(rule => ({ label: rule.label, event_type: rule.eventType, position_scope: rule.positionScope, min_yards: rule.minYards, max_yards: rule.maxYards, flat_points: rule.flatPoints, points_per_unit: null, is_active: true })) });
      await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "INITIALIZE_DIVISIONS", entity_type: "b36_divisions" } });
      return { success: true as const };
    }),
    generateSerpentineDraft: adminProcedure.input(z.object({ ownerOrder: z.array(uuid).length(LEAGUE_SIZE) })).mutation(async ({ ctx, input }) => {
      try {
        assertInauguralDraftOrderCanBePublished();
        if (new Set(input.ownerOrder).size !== LEAGUE_SIZE) throw new Error(`The serpentine order must contain ${LEAGUE_SIZE} unique programs.`);
        const snapshot = await getLeagueSnapshot();
        if (snapshot.owners.length !== LEAGUE_SIZE || input.ownerOrder.some(ownerId => !snapshot.owners.some(owner => owner.id === ownerId))) throw new Error(`Create all ${LEAGUE_SIZE} programs before generating the draft order.`);
        if (snapshot.totals.draftPickCount) throw new Error("The serpentine order cannot be regenerated after the draft has started.");
        await Promise.all(input.ownerOrder.map((ownerId, index) => supabaseRest("b36_owners", { method: "PATCH", query: { id: q.eq(ownerId) }, body: { draft_order: index + 1 } })));
        await supabaseRest("b36_draft_turns", { method: "DELETE", query: { id: "not.is.null" }, prefer: "return=minimal" });
        await supabaseRest("b36_draft_turns", { method: "POST", body: buildSerpentineTurns(input.ownerOrder).map(turn => ({ global_pick: turn.globalPick, round_number: turn.roundNumber, owner_id: turn.ownerId })) });
        await supabaseRest("b36_draft_state", { method: "PATCH", query: { id: q.eq(true) }, body: { status: "SETUP", active_turn_id: null, active_position: null, updated_at: new Date().toISOString(), updated_by_open_id: ctx.user.openId } });
        await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "GENERATE_SERPENTINE_DRAFT", entity_type: "b36_draft_turns", detail: { owner_order: input.ownerOrder } } });
      } catch (error) { asError(error); }
      return { success: true as const };
    }),
    startDraftLottery: adminProcedure.mutation(async ({ ctx }) => {
      try {
        assertInauguralDraftOrderCanBePublished();
        const schedule = await getDraftLotterySchedule();
        if (Date.now() < new Date(schedule.scheduledFor).getTime()) throw new Error(`The lottery is scheduled for ${new Date(schedule.scheduledFor).toLocaleString("en-US", { timeZone: "America/New_York", dateStyle: "full", timeStyle: "short" })} Eastern and still requires commissioner approval at that time.`);
        const snapshot = await getLeagueSnapshot();
        if (snapshot.owners.length !== LEAGUE_SIZE) throw new Error(`All ${LEAGUE_SIZE} programs must be configured before the lottery can start.`);
        if (snapshot.totals.draftPickCount) throw new Error("The draft lottery cannot start after a selection has been made.");
        const active = await supabaseRest<Array<{ id: string }>>("b36_draft_lotteries", { query: { select: "id", status: "in.(RUNNING,PAUSED)", limit: "1" } });
        if (active[0]) throw new Error("A draft lottery is already active. Pause, resume, or abort that draw before starting another.");
        const ownerOrder = secureShuffle(snapshot.owners.map(owner => owner.id));
        const now = new Date().toISOString();
        const commitment = lotteryCommitment(ownerOrder);
        const lottery = await supabaseRest<Array<{ id: string }>>("b36_draft_lotteries", { method: "POST", body: { status: "RUNNING", owner_order: ownerOrder, owner_snapshot: snapshot.owners.map(owner => ({ id: owner.id, teamName: owner.teamName, displayName: owner.displayName, nickname: owner.nickname, logoUrl: owner.logoUrl, primaryColor: null, accentColor: null })), order_commitment: commitment, reveal_interval_seconds: LOTTERY_REVEAL_INTERVAL_SECONDS, revealed_count: 0, started_at: now, elapsed_ms_before_pause: 0, created_by_open_id: ctx.user.openId, updated_at: now } });
        if (!lottery[0]?.id) throw new Error("The draft lottery could not be started.");
        await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "DRAFT_LOTTERY_STARTED", entity_type: "b36_draft_lotteries", entity_id: lottery[0].id, detail: { order_commitment: commitment, reveal_interval_seconds: LOTTERY_REVEAL_INTERVAL_SECONDS } } });
        return { success: true as const, lotteryId: lottery[0].id };
      } catch (error) { asError(error); }
    }),
    pauseDraftLottery: adminProcedure.mutation(async ({ ctx }) => {
      try {
        const running = await supabaseRest<Array<{ id: string; started_at: string | null; elapsed_ms_before_pause: number }>>("b36_draft_lotteries", { query: { select: "id,started_at,elapsed_ms_before_pause", status: q.eq("RUNNING"), order: "created_at.desc", limit: "1" } });
        const lottery = running[0];
        if (!lottery?.started_at) throw new Error("There is no running draft lottery to pause.");
        await supabaseRpc("b36_sync_draft_lottery", { p_lottery_id: lottery.id });
        const elapsed = Number(lottery.elapsed_ms_before_pause) + Math.max(0, Date.now() - new Date(lottery.started_at).getTime());
        const now = new Date().toISOString();
        await supabaseRest("b36_draft_lotteries", { method: "PATCH", query: { id: q.eq(lottery.id), status: q.eq("RUNNING") }, body: { status: "PAUSED", elapsed_ms_before_pause: elapsed, paused_at: now, updated_at: now } });
        await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "DRAFT_LOTTERY_PAUSED", entity_type: "b36_draft_lotteries", entity_id: lottery.id, detail: { elapsed_ms: elapsed } } });
        return { success: true as const };
      } catch (error) { asError(error); }
    }),
    resumeDraftLottery: adminProcedure.mutation(async ({ ctx }) => {
      try {
        const paused = await supabaseRest<Array<{ id: string }>>("b36_draft_lotteries", { query: { select: "id", status: q.eq("PAUSED"), order: "created_at.desc", limit: "1" } });
        const lottery = paused[0];
        if (!lottery) throw new Error("There is no paused draft lottery to resume.");
        const now = new Date().toISOString();
        await supabaseRest("b36_draft_lotteries", { method: "PATCH", query: { id: q.eq(lottery.id), status: q.eq("PAUSED") }, body: { status: "RUNNING", started_at: now, paused_at: null, updated_at: now } });
        await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "DRAFT_LOTTERY_RESUMED", entity_type: "b36_draft_lotteries", entity_id: lottery.id } });
        return { success: true as const };
      } catch (error) { asError(error); }
    }),
    abortDraftLottery: adminProcedure.input(z.object({ reason: z.string().trim().min(4).max(500) })).mutation(async ({ ctx, input }) => {
      try {
        const active = await supabaseRest<Array<{ id: string }>>("b36_draft_lotteries", { query: { select: "id", status: "in.(RUNNING,PAUSED)", order: "created_at.desc", limit: "1" } });
        const lottery = active[0];
        if (!lottery) throw new Error("There is no active draft lottery to abort.");
        const now = new Date().toISOString();
        await supabaseRest("b36_draft_lotteries", { method: "PATCH", query: { id: q.eq(lottery.id) }, body: { status: "ABORTED", aborted_at: now, abort_reason: input.reason, updated_at: now } });
        await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "DRAFT_LOTTERY_ABORTED", entity_type: "b36_draft_lotteries", entity_id: lottery.id, detail: { reason: input.reason } } });
        return { success: true as const };
      } catch (error) { asError(error); }
    }),
    startSerpentineDraft: adminProcedure.mutation(async ({ ctx }) => {
      try {
        await syncFbsPoolAndSchedule(2026);
        const pending = await supabaseRest<Array<{ id: string; round_number: number }>>("b36_draft_turns", { query: { select: "id,round_number", status: q.eq("PENDING"), order: "global_pick.asc", limit: "1" } });
        if (!pending[0]) throw new Error("Generate a serpentine draft order before opening the draft.");
        assertInauguralDraftRoundIsOpen(pending[0].round_number);
        const now = new Date(); const expiresAt = new Date(now.getTime() + DRAFT_CLOCK_MS).toISOString();
        await supabaseRest("b36_draft_turns", { method: "PATCH", query: { id: q.eq(pending[0].id) }, body: { status: "ACTIVE", opened_at: now.toISOString(), expires_at: expiresAt } });
        await supabaseRest("b36_draft_state", { method: "PATCH", query: { id: q.eq(true) }, body: { status: "OPEN", active_turn_id: pending[0].id, active_position: null, updated_at: now.toISOString(), updated_by_open_id: ctx.user.openId } });
        await notifyOwnerWhenUpcomingPickSafely(pending[0].id);
      } catch (error) { asError(error); }
      return { success: true as const };
    }),
    liveAutomationStatus: adminProcedure.query(async () => {
      const rows = await supabaseRest<Array<{ season: number; enabled: boolean; last_refresh_at: string | null }>>("b36_automation_config", { query: { select: "season,enabled,last_refresh_at", id: q.eq(true) } });
      return rows[0] ?? null;
    }),
    // CFBD account usage for the Automation tab, with the floor the cron loop stops at. Polled
    // every 15s by the page but served from the 10-minute /info cache, so it costs one CFBD call
    // per 10 minutes per instance.
    cfbdUsage: adminProcedure.query(async () => {
      try { return { ok: true as const, ...(await getCfbdUsage()), floor: CFBD_QUOTA_FLOOR }; }
      catch (error) { return { ok: false as const, error: error instanceof Error ? error.message : String(error), floor: CFBD_QUOTA_FLOOR, remainingCalls: null, monthlyLimit: null, tier: null, raw: null, fetchedAt: new Date().toISOString() }; }
    }),
    setLiveAutomation: adminProcedure.input(z.object({ enabled: z.boolean() })).mutation(async ({ ctx, input }) => {
      await supabaseRest("b36_automation_config", { method: "PATCH", query: { id: q.eq(true) }, body: { enabled: input.enabled, updated_at: new Date().toISOString() } });
      await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: input.enabled ? "ENABLE_LIVE_AUTOMATION" : "DISABLE_LIVE_AUTOMATION", entity_type: "b36_automation_config" } });
      return { success: true as const };
    }),
    runLiveRefreshNow: adminProcedure.mutation(async ({ ctx }) => {
      try {
        const result = await runGamedayRefresh({ force: true });
        await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "RUN_LIVE_REFRESH", entity_type: "b36_automation_config", detail: result } });
        return { success: true as const, ...result };
      } catch (error) { asError(error); }
    }),
    // A direct runLiveRefreshNow call just hit the platform's 60s function timeout - the exact same
    // code path the once-a-minute cron runs. A killed invocation never reaches runGamedayRefresh's own
    // try/catch, so last_refresh_status/last_refresh_at only reflect whichever tick last happened to
    // finish in time, not that every tick succeeds. This times each cheap stage up through computing
    // the backlog (relevantGames) WITHOUT running the expensive per-game reconciliation loop, so it
    // can't itself time out, and reports how large the backlog actually is right now.
    debugRefreshTiming: adminProcedure.mutation(async () => {
      const timings: Record<string, number> = {};
      const time = async <T,>(label: string, fn: () => Promise<T>): Promise<T> => {
        const start = Date.now();
        try { return await fn(); } finally { timings[label] = Date.now() - start; }
      };
      const config = (await supabaseRest<Array<{ season: number; enabled: boolean }>>("b36_automation_config", { query: { select: "season,enabled", id: q.eq(true) } }))[0];
      if (!config) throw new Error("36 Football automation is not configured.");
      const schedule = await time("syncFbsPoolAndSchedule", () => syncFbsPoolAndSchedule(config.season));
      const snapshot = await time("getLeagueSnapshot", () => getLeagueSnapshot());
      const selectedSchoolPositions = snapshot.owners.flatMap(owner => owner.picks.map(pick => ({ schoolName: pick.schoolName, position: pick.position as LivePosition, draftSlotId: pick.id })));
      const scoreboard = await time("getLiveScoreboard", () => getLiveScoreboard());
      const backlog = await time("computeRelevantGames", async () => {
        const scoreboardStatusById = new Map(scoreboard.filter(game => game.id).map(game => [game.id, game.status ?? null]));
        const scoreboardGames = scoreboard.filter(game => game.id).map(game => schedule.games.find(source => source.id === game.id)).filter((game): game is NonNullable<typeof game> => Boolean(game));
        const lockedWeekNumbers = new Set(snapshot.weeks.filter(week => week.status === "FINAL").map(week => week.weekNumber));
        const draftedGames = scoreboardGames.filter(game => selectedSchoolPositions.some(selection => normalizeSchoolForComparison(selection.schoolName) === normalizeSchoolForComparison(game.homeTeam) || normalizeSchoolForComparison(selection.schoolName) === normalizeSchoolForComparison(game.awayTeam)));
        const lockedWeekCompletedIds = draftedGames.filter(game => lockedWeekNumbers.has(game.week) && game.completed).map(game => game.id);
        const settledGameIds = new Set<number>();
        if (lockedWeekCompletedIds.length) {
          const officialRows = await supabaseRestAll<{ source_game_id: number | null }>("b36_scoring_events", { query: { select: "source_game_id", source_game_id: `in.(${lockedWeekCompletedIds.join(",")})`, audit_action: "eq.ENTRY", is_provisional: "eq.false", order: "id.asc" } });
          officialRows.forEach(row => { if (row.source_game_id) settledGameIds.add(row.source_game_id); });
        }
        const relevantGames = draftedGames.filter(game => !settledGameIds.has(game.id));
        const trulyInProgress = relevantGames.filter(game => scoreboardStatusById.get(game.id) === "in_progress");
        const byWeek = new Map<number, number>();
        for (const game of relevantGames) byWeek.set(game.week, (byWeek.get(game.week) ?? 0) + 1);
        // getLiveScoreboard() hits CFBD's /scoreboard with no week/year - that endpoint only ever
        // returns TODAY's games. draftedGames/relevantGames above are filtered through scoreboardGames,
        // so any drafted-school game whose day has already passed is invisible to this computation no
        // matter how unsettled it still is. This second pass answers the same question directly from
        // the full season schedule instead, to show exactly what's disappearing.
        const draftedGamesFromFullSchedule = schedule.games.filter(game => selectedSchoolPositions.some(selection => normalizeSchoolForComparison(selection.schoolName) === normalizeSchoolForComparison(game.homeTeam) || normalizeSchoolForComparison(selection.schoolName) === normalizeSchoolForComparison(game.awayTeam)));
        const lockedWeekCompletedIdsFull = draftedGamesFromFullSchedule.filter(game => lockedWeekNumbers.has(game.week) && game.completed).map(game => game.id);
        const settledGameIdsFull = new Set<number>();
        if (lockedWeekCompletedIdsFull.length) {
          const officialRowsFull = await supabaseRestAll<{ source_game_id: number | null }>("b36_scoring_events", { query: { select: "source_game_id", source_game_id: `in.(${lockedWeekCompletedIdsFull.join(",")})`, audit_action: "eq.ENTRY", is_provisional: "eq.false", order: "id.asc" } });
          officialRowsFull.forEach(row => { if (row.source_game_id) settledGameIdsFull.add(row.source_game_id); });
        }
        const relevantGamesFull = draftedGamesFromFullSchedule.filter(game => game.completed && !settledGameIdsFull.has(game.id));
        const byWeekFull = new Map<number, number>();
        for (const game of relevantGamesFull) byWeekFull.set(game.week, (byWeekFull.get(game.week) ?? 0) + 1);
        return {
          scoreboardLimited: { draftedGameCount: draftedGames.length, settledGameCount: settledGameIds.size, relevantGameCount: relevantGames.length, trulyInProgressCount: trulyInProgress.length, relevantGamesByWeek: Object.fromEntries(byWeek), relevantGameIds: relevantGames.map(game => game.id) },
          fullScheduleBased: { draftedCompletedGameCount: draftedGamesFromFullSchedule.filter(g => g.completed).length, settledGameCount: settledGameIdsFull.size, unsettledCompletedGameCount: relevantGamesFull.length, unsettledByWeek: Object.fromEntries(byWeekFull), unsettledGameIds: relevantGamesFull.map(game => ({ id: game.id, week: game.week, homeTeam: game.homeTeam, awayTeam: game.awayTeam })) },
        };
      });
      return { season: config.season, automationEnabled: config.enabled, teamCount: schedule.teamCount, scheduleGameCount: schedule.gameCount, timingsMs: timings, backlog };
    }),
    upsertDivision: adminProcedure.input(z.object({ id: uuid.optional(), name: z.string().trim().min(2).max(80), identity: z.string().trim().max(160).nullable().optional(), logoUrl: z.string().url().max(1000).nullable().optional(), logoDataUrl: z.string().max(2_000_000).nullable().optional(), sortOrder: z.number().int().min(1).max(6) })).mutation(async ({ ctx, input }) => {
      // A division's logo can arrive two ways: an already-hosted URL pasted in directly, or a file
      // picked from disk (base64 data URL) that needs decoding and uploading first, exactly like a
      // team owner's own logo upload already works.
      const uploadedLogo = input.logoDataUrl ? decodeRegistrationLogo(input.logoDataUrl) : null;
      const storedLogo = uploadedLogo ? await storagePut(`division-logos/${crypto.randomUUID()}.${uploadedLogo.extension}`, uploadedLogo.bytes, uploadedLogo.contentType) : null;
      const values = { name: input.name, identity: input.identity ?? null, logo_url: storedLogo?.url ?? input.logoUrl ?? null, sort_order: input.sortOrder };
      if (input.id) await supabaseRest("b36_divisions", { method: "PATCH", query: { id: q.eq(input.id) }, body: values });
      else {
        const divisions = await supabaseRest<Array<{ id: string }>>("b36_divisions", { query: { select: "id" } });
        if (divisions.length >= DIVISION_COUNT) throw new TRPCError({ code: "CONFLICT", message: `The league is fixed at ${DIVISION_COUNT} division${DIVISION_COUNT === 1 ? "" : "s"}.` });
        await supabaseRest("b36_divisions", { method: "POST", body: values });
      }
      await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "SAVE_DIVISION", entity_type: "b36_divisions", entity_id: input.id ?? null } });
      return { success: true as const };
    }),
    upsertOwner: adminProcedure.input(z.object({ id: uuid.optional(), displayName: z.string().trim().min(2).max(120), teamName: z.string().trim().min(2).max(120), nickname: z.string().trim().max(80).nullable().optional(), programIdentity: z.string().trim().max(160).nullable().optional(), logoUrl: z.string().url().max(1000).nullable().optional(), email: z.string().trim().email().nullable().optional(), divisionId: uuid.nullable(), isCommissioner: z.boolean().optional() })).mutation(async ({ ctx, input }) => {
      const values = { display_name: input.displayName, team_name: input.teamName, nickname: input.nickname ?? null, program_identity: input.programIdentity ?? null, logo_url: input.logoUrl ?? null, email: input.email?.toLowerCase() ?? null, division_id: input.divisionId, is_commissioner: input.isCommissioner ?? false };
      try {
        const snapshot = await getLeagueSnapshot();
        const existingOwner = input.id ? snapshot.owners.find(owner => owner.id === input.id) : undefined;
        if (input.divisionId && existingOwner?.divisionId !== input.divisionId) {
          const targetDivision = snapshot.divisions.find(division => division.id === input.divisionId);
          if (!targetDivision) throw new Error("Choose one of the configured divisions.");
          if (targetDivision.owners.filter(owner => owner.id !== input.id).length >= OWNERS_PER_DIVISION) throw new Error(`Each division is limited to ${OWNERS_PER_DIVISION} owners.`);
        }
        if (input.id) await supabaseRest("b36_owners", { method: "PATCH", query: { id: q.eq(input.id) }, body: values });
        else {
          if (snapshot.owners.length >= LEAGUE_SIZE) throw new Error(`The league has reached its ${LEAGUE_SIZE}-owner limit.`);
          await supabaseRest("b36_owners", { method: "POST", body: values });
        }
        await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "SAVE_OWNER", entity_type: "b36_owners", entity_id: input.id ?? null } });
      } catch (error) { asError(error); }
      return { success: true as const };
    }),
    swapOwnerDivisions: adminProcedure.input(z.object({ ownerAId: uuid, ownerBId: uuid })).mutation(async ({ ctx, input }) => {
      if (input.ownerAId === input.ownerBId) throw new TRPCError({ code: "BAD_REQUEST", message: "Choose two different programs to swap." });
      try {
        const snapshot = await getLeagueSnapshot();
        const ownerA = snapshot.owners.find(owner => owner.id === input.ownerAId);
        const ownerB = snapshot.owners.find(owner => owner.id === input.ownerBId);
        if (!ownerA || !ownerB) throw new Error("Choose two existing Big 36 programs to swap.");
        await supabaseRest("b36_owners", { method: "PATCH", query: { id: q.eq(ownerA.id) }, body: { division_id: ownerB.divisionId } });
        await supabaseRest("b36_owners", { method: "PATCH", query: { id: q.eq(ownerB.id) }, body: { division_id: ownerA.divisionId } });
        await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "SWAP_OWNER_DIVISIONS", entity_type: "b36_owners", entity_id: ownerA.id, detail: { swappedWith: ownerB.id } } });
      } catch (error) { asError(error); }
      return { success: true as const };
    }),
    saveDraftPlan: adminProcedure.input(z.object({ ownerId: uuid, assignments: z.array(z.object({ position: positionSchema, draftPosition: z.number().int().min(1).max(LEAGUE_SIZE) })).length(6) })).mutation(async ({ ctx, input }) => {
      if (!hasBalancedDraftAssignments(input.assignments)) throw new TRPCError({ code: "BAD_REQUEST", message: "Every owner must have one draft slot per position and the six positions must total exactly 111." });
      try {
        const slots = await getAllDraftSlots();
        const conflict = slots.find(slot => slot.owner_id !== input.ownerId && input.assignments.some(assignment => assignment.position === slot.position && assignment.draftPosition === slot.draft_position));
        if (conflict) throw new Error(`Draft slot ${conflict.draft_position} for ${conflict.position} is already assigned.`);
        await supabaseRest("b36_draft_slots", { method: "DELETE", query: { owner_id: q.eq(input.ownerId) }, prefer: "return=minimal" });
        await supabaseRest("b36_draft_slots", { method: "POST", body: input.assignments.map(assignment => ({ owner_id: input.ownerId, position: assignment.position, draft_position: assignment.draftPosition })) });
        await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "SAVE_DRAFT_PLAN", entity_type: "b36_draft_slots", detail: { owner_id: input.ownerId } } });
      } catch (error) { asError(error); }
      return { success: true as const };
    }),
    setDraftState: adminProcedure.input(z.object({ status: z.enum(["SETUP", "OPEN", "PAUSED", "COMPLETE"]), activePosition: positionSchema.nullable() })).mutation(async ({ ctx, input }) => {
      await supabaseRest("b36_draft_state", { method: "PATCH", query: { id: q.eq(true) }, body: { status: input.status, active_position: input.status === "OPEN" ? input.activePosition : null, updated_at: new Date().toISOString(), updated_by_open_id: ctx.user.openId } });
      if (input.status === "OPEN") {
        // Resuming from a pause (or starting fresh): give any turn that's already ACTIVE a brand-new
        // pick clock, so time that passed while the draft was paused doesn't silently count against
        // the owner currently on the clock.
        const freshExpiresAt = new Date(Date.now() + DRAFT_CLOCK_MS).toISOString();
        await supabaseRest("b36_draft_turns", { method: "PATCH", query: { status: q.eq("ACTIVE") }, body: { expires_at: freshExpiresAt, opened_at: new Date().toISOString() } });
      }
      await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "SET_DRAFT_STATE", entity_type: "b36_draft_state", detail: { status: input.status, active_position: input.activePosition } } });
      return { success: true as const };
    }),
    clearDraftPick: adminProcedure.input(z.object({ globalPick: z.number().int().min(1).max(DRAFT_PICK_COUNT) })).mutation(async ({ ctx, input }) => {
      try {
        const turns = await supabaseRest<Array<{ id: string; status: string; draft_slot_id: string | null; owner_id: string }>>("b36_draft_turns", { query: { select: "id,status,draft_slot_id,owner_id", global_pick: q.eq(input.globalPick), limit: "1" } });
        const turn = turns[0];
        if (!turn) throw new Error("No draft turn exists for that pick number.");
        if (turn.status !== "PICKED" || !turn.draft_slot_id) throw new Error("That pick has not been made yet, so there is nothing to clear.");
        const slots = await supabaseRest<Array<{ id: string; school_name: string | null; position: string }>>("b36_draft_slots", { query: { select: "id,school_name,position", id: q.eq(turn.draft_slot_id), limit: "1" } });
        const slot = slots[0];
        await supabaseRest("b36_draft_slots", { method: "PATCH", query: { id: q.eq(turn.draft_slot_id) }, body: { school_name: null, selected_at: null, selected_by_open_id: null } });
        await supabaseRest("b36_draft_turns", { method: "PATCH", query: { id: q.eq(turn.id) }, body: { status: "SKIPPED", picked_at: null, draft_slot_id: null, skipped_at: new Date().toISOString() } });
        await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "DRAFT_PICK_CLEARED", entity_type: "b36_draft_turns", entity_id: turn.id, detail: { globalPick: input.globalPick, clearedSchool: slot?.school_name ?? null, position: slot?.position ?? null, ownerId: turn.owner_id } } });
        return { success: true as const, clearedSchool: slot?.school_name ?? null, position: slot?.position ?? null };
      } catch (error) { asError(error); }
    }),
    clearOwnerPositionSlot: adminProcedure.input(z.object({ ownerId: uuid, position: positionSchema })).mutation(async ({ ctx, input }) => {
      try {
        const slots = await getAllDraftSlots();
        const target = slots.find(slot => slot.owner_id === input.ownerId && slot.position === input.position);
        if (!target) throw new Error("This owner has no draft slot for that position.");
        if (!target.school_name) throw new Error("This position hasn't been drafted yet — nothing to clear.");
        const clearedSchool = target.school_name;
        await supabaseRest("b36_draft_slots", { method: "PATCH", query: { id: q.eq(target.id) }, body: { school_name: null, selected_at: null, selected_by_open_id: null } });
        const linkedTurns = await supabaseRest<Array<{ id: string; global_pick: number }>>("b36_draft_turns", { query: { select: "id,global_pick", draft_slot_id: q.eq(target.id) } });
        for (const turn of linkedTurns) {
          await supabaseRest("b36_draft_turns", { method: "PATCH", query: { id: q.eq(turn.id) }, body: { status: "SKIPPED", picked_at: null, draft_slot_id: null, skipped_at: new Date().toISOString() } });
        }
        await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "DRAFT_SLOT_CLEARED", entity_type: "b36_draft_slots", entity_id: target.id, detail: { ownerId: input.ownerId, position: input.position, clearedSchool, relinkedTurns: linkedTurns.map(turn => turn.global_pick) } } });
        return { success: true as const, clearedSchool };
      } catch (error) { asError(error); }
    }),
    recordDraftPick: adminProcedure.input(z.object({ ownerId: uuid, position: positionSchema, schoolName: z.string().trim().min(2).max(120), globalPick: z.number().int().min(1).max(DRAFT_PICK_COUNT).optional() })).mutation(async ({ ctx, input }) => {
      try {
        const slots = await getAllDraftSlots();
        const target = slots.find(slot => slot.owner_id === input.ownerId && slot.position === input.position);
        if (!target) throw new Error("This owner has no approved draft slot for that position.");
        assertSchoolPositionAvailable(slots.filter(slot => slot.school_name).map(slot => ({ ownerId: slot.owner_id as unknown as number, schoolName: slot.school_name!, position: slot.position })), { ownerId: input.ownerId as unknown as number, schoolName: input.schoolName, position: input.position });
        const now = new Date().toISOString();
        await supabaseRest("b36_draft_slots", { method: "PATCH", query: { id: q.eq(target.id) }, body: { school_name: normalizeSchoolName(input.schoolName), selected_at: now, selected_by_open_id: ctx.user.openId } });
        await supabaseRest("b36_draft_queue_entries", { method: "DELETE", query: { owner_id: q.eq(input.ownerId), position: q.eq(input.position) } });
        let turnToResolve: { id: string; status: "PENDING" | "ACTIVE" | "SKIPPED" | "PICKED"; global_pick: number } | undefined;
        if (input.globalPick) {
          const specificTurns = await supabaseRest<Array<{ id: string; status: "PENDING" | "ACTIVE" | "SKIPPED" | "PICKED"; global_pick: number; owner_id: string }>>("b36_draft_turns", { query: { select: "id,status,global_pick,owner_id", global_pick: q.eq(input.globalPick), limit: "1" } });
          const specific = specificTurns[0];
          if (!specific) throw new Error(`No draft turn exists for pick ${input.globalPick}.`);
          if (specific.owner_id !== input.ownerId) throw new Error(`Pick ${input.globalPick} does not belong to this owner.`);
          if (specific.status !== "SKIPPED" && specific.status !== "ACTIVE") throw new Error(`Pick ${input.globalPick} is not currently skipped or active (status: ${specific.status}).`);
          turnToResolve = specific;
        } else {
          const ownerTurns = await supabaseRest<Array<{ id: string; status: "PENDING" | "ACTIVE" | "SKIPPED" | "PICKED"; global_pick: number }>>("b36_draft_turns", { query: { select: "id,status,global_pick", owner_id: q.eq(input.ownerId), status: "in.(SKIPPED,ACTIVE)", order: "global_pick.asc" } });
          turnToResolve = ownerTurns.find(turn => turn.status === "SKIPPED") ?? ownerTurns.find(turn => turn.status === "ACTIVE");
        }
        if (turnToResolve) {
          const now2 = new Date();
          const wasActive = turnToResolve.status === "ACTIVE";
          await supabaseRest("b36_draft_turns", { method: "PATCH", query: { id: q.eq(turnToResolve.id) }, body: { status: "PICKED", picked_at: now, draft_slot_id: target.id, expires_at: null } });
          if (wasActive) await activateNextPendingTurn(now2, inauguralDraftWindow(now2));
        }
        await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "ADMIN_DRAFT_OVERRIDE", entity_type: "b36_draft_slots", entity_id: target.id, detail: { resolvedTurnId: turnToResolve?.id ?? null, resolvedGlobalPick: turnToResolve?.global_pick ?? null } } });
        return { success: true as const, draftPosition: target.draft_position };
      } catch (error) { asError(error); }
    }),
    createWeek: adminProcedure.input(z.object({ weekNumber: z.number().int().min(0).max(20), label: z.string().trim().min(2).max(80), status: z.enum(["UPCOMING", "OPEN", "FINAL"]).default("UPCOMING") })).mutation(async ({ ctx, input }) => {
      // This form used to be the only way to touch a week, and submitting it for an existing week
      // INSERTED a second row for that week number. Refuse that; setWeekStatus changes an existing week.
      const existing = await supabaseRest<Array<{ id: string }>>("b36_scoring_weeks", { query: { select: "id", week_number: `eq.${input.weekNumber}` } });
      if (existing.length) throw new TRPCError({ code: "CONFLICT", message: `Week ${input.weekNumber} already exists. Use Mark final / Reopen to change its status.` });
      await supabaseRest("b36_scoring_weeks", { method: "POST", body: { week_number: input.weekNumber, label: input.label, status: input.status } });
      await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "CREATE_WEEK", entity_type: "b36_scoring_weeks" } });
      return { success: true as const };
    }),
    upsertRule: adminProcedure.input(z.object({ id: uuid.optional(), label: z.string().trim().min(3).max(120), eventType: eventTypeSchema, positionScope: z.enum(["ALL", ...positions]), minYards: z.number().int().min(0).max(109).nullable(), maxYards: z.number().int().min(0).max(109).nullable(), flatPoints: z.number().min(-100).max(100).nullable(), pointsPerUnit: z.number().min(-10).max(10).nullable(), isActive: z.enum(["true", "false"]).default("true") }).refine(value => value.flatPoints !== null || value.pointsPerUnit !== null, { message: "Set either flat points or points per unit." })).mutation(async ({ ctx, input }) => {
      const values = { label: input.label, event_type: input.eventType, position_scope: input.positionScope, min_yards: input.minYards, max_yards: input.maxYards, flat_points: input.flatPoints, points_per_unit: input.pointsPerUnit, is_active: input.isActive === "true" };
      if (input.id) await supabaseRest("b36_scoring_rules", { method: "PATCH", query: { id: q.eq(input.id) }, body: values });
      else await supabaseRest("b36_scoring_rules", { method: "POST", body: values });
      await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "SAVE_SCORING_RULE", entity_type: "b36_scoring_rules", entity_id: input.id ?? null } });
      return { success: true as const };
    }),
    // Apply the weekly external NCAA audit to the ledger. The report (see server/external-audit.ts)
    // is the league's source of truth once a week's games are final; CFBD is only the live feed.
    // For every group in the report: current site total for that b36 week (fresh, paginated read -
    // not the 15s-cached snapshot, so a dry run right after an apply reflects the apply) minus the
    // NCAA total is the correction. Each nonzero difference becomes ONE official ledger row of type
    // NCAA_AUDIT_ADJUSTMENT carrying the audit's play-by-play as its note, tied to the group's game
    // (source_game_id) so the gameday loop's settledGameIds treats that game as done and stops
    // reconciling it against CFBD. Re-running the same report is a no-op by construction: every
    // corrected group is already at zero difference. dryRun (default) reports the full plan and
    // writes nothing. Groups are independent: one failed insert is reported, not fatal to the rest.
    applyExternalAudit: adminProcedure.input(z.object({ week: z.number().int().min(0), reportText: z.string().min(20).max(2_000_000), dryRun: z.boolean().default(true), source: z.string().trim().min(1).max(120).default("NCAA audit") })).mutation(async ({ ctx, input }) => {
      const automationRows = await supabaseRest<Array<{ season: number }>>("b36_automation_config", { query: { select: "season", id: q.eq(true) } });
      const season = automationRows[0]?.season;
      if (!season) throw new Error("No season configured.");
      // No CFBD call anywhere in this endpoint, on purpose. The schedule is read from the
      // b36_source_games table the gameday loop already syncs, not from CFBD's /games - so the NCAA
      // audit can still be applied while the CFBD account is unavailable. That is not hypothetical:
      // the CFBD monthly quota ran out on 2026-09-26 at 9:22pm ET, and correcting week 4 from the
      // external audit was the only way to finish the week until it reset. b36 week 0 is the Aug 29
      // slice of CFBD week 1, so b36 weeks 0 and 1 both read CFBD week 1 and resolveB36WeekNumber
      // keeps the games that belong to the requested b36 week; every other week maps one to one.
      const snapshot = await getLeagueSnapshot();
      const weekRow = snapshot.weeks.find(week => week.weekNumber === input.week);
      if (!weekRow) throw new Error(`No scoring week row for b36 week ${input.week}.`);
      // Postseason: CFBD files every bowl and playoff game as week 1 (rounds are told apart by date
      // in resolveB36WeekNumber), so the schedule read is always CFBD week 1 there.
      const cfbdWeeks = IS_POSTSEASON ? [1] : input.week === 0 ? [1] : [input.week];
      const sourceGames = await supabaseRestAll<{ cfbd_game_id: number; week_number: number; start_date: string; home_team: string; away_team: string }>("b36_source_games", { query: { select: "cfbd_game_id,week_number,start_date,home_team,away_team", season: `eq.${season}`, season_type: `eq.${SEASON_TYPE}`, week_number: `in.(${cfbdWeeks.join(",")})`, order: "cfbd_game_id.asc" } });
      const weekGames = sourceGames.filter(game => resolveB36WeekNumber({ week: game.week_number, startDate: game.start_date }) === input.week).map(game => ({ id: game.cfbd_game_id, homeTeam: game.home_team, awayTeam: game.away_team }));
      const report = parseExternalAuditReport(input.reportText);
      if (!report.groups.length) throw new Error("No group lines found in the report text - is this the full audit output?");
      const key = (school: string, position: string) => `${normalizeSchoolForComparison(school)}::${position}`;
      const slots = snapshot.owners.flatMap(owner => owner.picks.map(pick => ({ draftSlotId: pick.id, schoolName: pick.schoolName, position: pick.position as LivePosition, ownerName: owner.teamName })));
      const slotByKey = new Map(slots.map(slot => [key(slot.schoolName, slot.position), slot]));
      // Fresh per-slot totals for this week, past PostgREST's 1000-row cap.
      const slotIds = slots.map(slot => slot.draftSlotId);
      const rows = slotIds.length ? await supabaseRestAll<{ draft_slot_id: string; computed_points: number }>("b36_scoring_events", { query: { select: "draft_slot_id,computed_points", draft_slot_id: `in.(${slotIds.join(",")})`, week_id: `eq.${weekRow.id}`, order: "id.asc" } }) : [];
      const currentBySlot = new Map<string, number>();
      for (const row of rows) currentBySlot.set(row.draft_slot_id, (currentBySlot.get(row.draft_slot_id) ?? 0) + Number(row.computed_points));
      const currentByGroup = new Map<string, number>();
      for (const slot of slots) currentByGroup.set(key(slot.schoolName, slot.position), Number((currentBySlot.get(slot.draftSlotId) ?? 0).toFixed(2)));
      const plan = planExternalAuditAdjustments(report, currentByGroup, key);
      const gameForSchool = (school: string) => weekGames.find(game => normalizeSchoolForComparison(game.homeTeam) === normalizeSchoolForComparison(school) || normalizeSchoolForComparison(game.awayTeam) === normalizeSchoolForComparison(school));
      const results: Array<{ school: string; position: string; owner: string; expectedPoints: number; currentPoints: number | null; delta: number; status: string; note?: string; error?: string }> = [];
      for (const row of plan) {
        if (row.status !== "adjust") { results.push({ school: row.school, position: row.position, owner: row.owner, expectedPoints: row.expectedPoints, currentPoints: row.currentPoints, delta: row.delta, status: row.status }); continue; }
        const slot = slotByKey.get(key(row.school, row.position))!;
        const game = gameForSchool(row.school);
        const note = `${input.source}${report.pulledAt ? ` (pulled ${report.pulledAt})` : ""}: site ${row.currentPoints} -> NCAA ${row.expectedPoints}. ${row.how.join("; ")}`.slice(0, 1000);
        if (input.dryRun) { results.push({ school: row.school, position: row.position, owner: row.owner, expectedPoints: row.expectedPoints, currentPoints: row.currentPoints, delta: row.delta, status: "would-adjust", note }); continue; }
        try {
          await supabaseRest("b36_scoring_events", { method: "POST", body: { week_id: weekRow.id, draft_slot_id: slot.draftSlotId, event_type: "NCAA_AUDIT_ADJUSTMENT", stat_value: 1, yard_distance: null, computed_points: row.delta, note, audit_action: "ENTRY", recorded_by_open_id: ctx.user.openId, source_event_key: `ncaa-audit:${input.week}:${slot.draftSlotId}:${row.currentPoints}->${row.expectedPoints}`, source_game_id: game?.id ?? null, is_provisional: false } });
          results.push({ school: row.school, position: row.position, owner: row.owner, expectedPoints: row.expectedPoints, currentPoints: row.currentPoints, delta: row.delta, status: "adjusted", note });
        } catch (error) {
          results.push({ school: row.school, position: row.position, owner: row.owner, expectedPoints: row.expectedPoints, currentPoints: row.currentPoints, delta: row.delta, status: "error", note, error: error instanceof Error ? error.message : String(error) });
        }
      }
      const count = (status: string) => results.filter(result => result.status === status).length;
      // Lock the week in the same call that applies the audit. The gameday loop keeps
      // re-reconciling OPEN weeks toward CFBD, and CFBD disagrees with the NCAA book on exactly the
      // plays the audit corrected - so any gap between "applied" and "FINAL" undoes the audit. Weeks 2
      // and 3 both drifted that way in the hours before the manual UPDATE ... SET status='FINAL' ran
      // (Clemson WR, Georgia Southern WR, Jacksonville State K, Notre Dame DST, South Florida WR) and
      // had to be re-applied. A dry run never locks; an apply with any write error leaves the week
      // open so the failed groups can be retried.
      let weekLocked = false;
      if (!input.dryRun && count("error") === 0 && weekRow.status !== "FINAL") {
        await supabaseRest("b36_scoring_weeks", { method: "PATCH", query: { id: q.eq(weekRow.id) }, body: { status: "FINAL" } });
        await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "LOCK_WEEK", entity_type: "b36_scoring_weeks", entity_id: weekRow.id, detail: { weekNumber: input.week, reason: `${input.source} applied`, adjusted: count("adjusted") } } });
        weekLocked = true;
      }
      return { week: input.week, dryRun: input.dryRun, source: input.source, pulledAt: report.pulledAt, groupsInReport: report.groups.length, matches: count("match"), wouldAdjust: count("would-adjust"), adjusted: count("adjusted"), errors: count("error"), unknownGroups: count("unknown-group"), netPointChange: results.filter(result => result.status === "would-adjust" || result.status === "adjusted").reduce((sum, result) => sum + result.delta, 0), weekLocked, weekStatus: weekLocked ? "FINAL" : weekRow.status, results };
    }),
    // Flip a week between OPEN and FINAL without SQL. FINAL is what stops the gameday loop from
    // touching the week's settled games (see settledGameIds in gameday-refresh).
    // Rebuild the draft research rows for a season by replaying it through the site's own
    // scoring model (see server/research-replay.ts). The playoff site runs this once for 2026
    // over the twelve playoff schools; VITE_RESEARCH_SEASON=2026 makes the research page and the
    // draft board read the result. Dry run returns the rows without writing.
    rebuildDraftResearch: adminProcedure.input(z.object({ season: z.number().int().min(2020).max(2100), schools: z.array(z.string().trim().min(2)).min(1).max(140).optional(), dryRun: z.boolean().default(true) })).mutation(async ({ ctx, input }) => {
      const schools = input.schools?.length ? input.schools : DRAFT_SCHOOL_POOL.length ? [...DRAFT_SCHOOL_POOL] : (await supabaseRest<Array<{ school_name: string }>>("b36_fbs_schools", { query: { select: "school_name", season: q.eq(input.season) } })).map(row => row.school_name);
      const started = Date.now();
      const result = await replaySeasonResearch({ season: input.season, schools });
      if (!input.dryRun) {
        await supabaseRest("b36_draft_research_units", { method: "POST", query: { on_conflict: "season,school_name,position" }, prefer: "resolution=merge-duplicates,return=minimal", body: result.rows.map(row => ({ ...row, calculated_at: new Date().toISOString() })) });
        await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: "DRAFT_RESEARCH_REBUILT", entity_type: "b36_draft_research_units", detail: { season: input.season, schools: schools.length, rows: result.rows.length, weeks: result.weeksReplayed, games: result.gamesReplayed } } });
      }
      return { season: input.season, dryRun: input.dryRun, schools: schools.length, rows: result.rows.length, weeksReplayed: result.weeksReplayed, gamesReplayed: result.gamesReplayed, elapsedMs: Date.now() - started, units: result.rows.map(row => ({ school: row.school_name, position: row.position, points: row.official_points, games: row.eligible_games, events: row.event_counts })) };
    }),
    setWeekStatus: adminProcedure.input(z.object({ weekNumber: z.number().int().min(0).max(20), status: z.enum(["UPCOMING", "OPEN", "FINAL"]) })).mutation(async ({ ctx, input }) => {
      const rows = await supabaseRest<Array<{ id: string; status: string }>>("b36_scoring_weeks", { query: { select: "id,status", week_number: `eq.${input.weekNumber}` } });
      if (!rows.length) throw new TRPCError({ code: "NOT_FOUND", message: `No scoring week row for week ${input.weekNumber}.` });
      for (const row of rows) await supabaseRest("b36_scoring_weeks", { method: "PATCH", query: { id: q.eq(row.id) }, body: { status: input.status } });
      await supabaseRest("b36_audit_events", { method: "POST", body: { actor_open_id: ctx.user.openId, action: input.status === "FINAL" ? "LOCK_WEEK" : "SET_WEEK_STATUS", entity_type: "b36_scoring_weeks", entity_id: rows[0].id, detail: { weekNumber: input.weekNumber, from: rows[0].status, to: input.status } } });
      return { success: true as const, weekNumber: input.weekNumber, status: input.status, rowsUpdated: rows.length };
    }),
    recordScoreEvent: adminProcedure.input(z.object({ weekId: uuid, schoolName: z.string().trim().min(2).max(120), position: positionSchema, eventType: eventTypeSchema, statValue: z.number().min(-10000).max(10000), yardDistance: z.number().int().min(0).max(109).nullable(), note: z.string().trim().max(1000).nullable() })).mutation(async ({ ctx, input }) => {
      try {
        const slot = await getDraftSlotByGroup(normalizeSchoolName(input.schoolName), input.position);
        const score = calculateEventScore(await getScoringRulesForEvent(input.eventType), input);
        await supabaseRest("b36_scoring_events", { method: "POST", body: { week_id: input.weekId, draft_slot_id: slot.id, event_type: input.eventType, stat_value: input.statValue, yard_distance: input.yardDistance, computed_points: score.points, note: input.note, audit_action: "ENTRY", recorded_by_open_id: ctx.user.openId } });
        return { success: true as const, points: score.points };
      } catch (error) { asError(error); }
    }),
    reverseScoreEvent: adminProcedure.input(z.object({ eventId: uuid, reason: z.string().trim().min(4).max(1000) })).mutation(async ({ ctx, input }) => {
      try {
        const original = await getScoreEvent(input.eventId);
        const reversal = buildReversal({ id: 1, statValue: original.stat_value, computedPoints: original.computed_points });
        await supabaseRest("b36_scoring_events", { method: "POST", body: { week_id: original.week_id, draft_slot_id: original.draft_slot_id, event_type: original.event_type, stat_value: reversal.statValue, yard_distance: original.yard_distance, computed_points: reversal.computedPoints, note: input.reason, audit_action: reversal.auditAction, correction_of_event_id: original.id, recorded_by_open_id: ctx.user.openId } });
        return { success: true as const };
      } catch (error) { asError(error); }
    }),
  }),
});
