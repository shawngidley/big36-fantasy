import { DRAFT_CLOSE_HOUR, DRAFT_DAYS, DRAFT_OPEN_HOUR, DRAFT_ORDER_DATE, DRAFT_WINDOW_LABEL, LEAGUE_SIZE } from "./league-config";

export type InauguralDraftDay = {
  id: string;
  dayNumber: number;
  weekday: string;
  dateLabel: string;
  dateKey: string;
  rounds: readonly [number, number];
  pickRange: readonly [number, number];
};

const easternLabel = (dateKey: string) => {
  const date = new Date(`${dateKey}T12:00:00-05:00`);
  return { weekday: date.toLocaleDateString("en-US", { weekday: "long", timeZone: "America/New_York" }), dateLabel: date.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "America/New_York" }) };
};

// Draft days come from VITE_DRAFT_DAYS (see shared/league-config); the default is the inaugural
// August 24-26, 2026 schedule, two rounds a day. Pick ranges follow the league size.
export const inauguralDraftDays: readonly InauguralDraftDay[] = DRAFT_DAYS.map((day, index) => ({
  id: `day-${index + 1}`,
  dayNumber: index + 1,
  ...easternLabel(day.dateKey),
  dateKey: day.dateKey,
  rounds: day.rounds,
  pickRange: [(day.rounds[0] - 1) * LEAGUE_SIZE + 1, day.rounds[1] * LEAGUE_SIZE] as const,
}));

const easternParts = (now: Date) => Object.fromEntries(new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
}).formatToParts(now).filter(part => part.type !== "literal").map(part => [part.type, part.value]));

export function inauguralDraftEasternMoment(now = new Date()) {
  const parts = easternParts(now);
  return { dateKey: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

export function inauguralDraftWindow(now = new Date()) {
  const eastern = inauguralDraftEasternMoment(now);
  const day = inauguralDraftDays.find(item => item.dateKey === eastern.dateKey);
  return { day, isOpen: Boolean(day && eastern.hour >= DRAFT_OPEN_HOUR && eastern.hour < DRAFT_CLOSE_HOUR), eastern };
}

export function assertInauguralDraftOrderCanBePublished(now = new Date()) {
  if (inauguralDraftEasternMoment(now).dateKey < DRAFT_ORDER_DATE) throw new Error(`The official randomized order is announced ${easternLabel(DRAFT_ORDER_DATE).weekday}, ${easternLabel(DRAFT_ORDER_DATE).dateLabel} (Eastern Time).`);
}

export function assertInauguralDraftWindow(now = new Date()) {
  const window = inauguralDraftWindow(now);
  if (window.isOpen) return window.day!;
  if (window.day) throw new Error(`Drafting is open ${window.day.weekday}, ${window.day.dateLabel}, from ${DRAFT_WINDOW_LABEL} Eastern Time.`);
  const first = inauguralDraftDays[0]!; const last = inauguralDraftDays[inauguralDraftDays.length - 1]!;
  throw new Error(first.dateKey === last.dateKey ? `The draft is open only ${first.weekday}, ${first.dateLabel}, from ${DRAFT_WINDOW_LABEL} Eastern Time.` : `The draft is open only ${first.dateLabel} through ${last.dateLabel}, from ${DRAFT_WINDOW_LABEL} Eastern Time.`);
}

export function assertInauguralDraftRoundIsOpen(roundNumber: number, now = new Date()) {
  const day = assertInauguralDraftWindow(now);
  if (roundNumber < day.rounds[0] || roundNumber > day.rounds[1]) throw new Error(`Round ${roundNumber} is scheduled for ${inauguralDraftDayForRound(roundNumber)?.weekday ?? "a later draft day"}; ${day.weekday} is limited to rounds ${day.rounds[0]} and ${day.rounds[1]}.`);
  return day;
}

export function inauguralDraftDayForRound(roundNumber: number): InauguralDraftDay | undefined {
  return inauguralDraftDays.find(day => roundNumber >= day.rounds[0] && roundNumber <= day.rounds[1]);
}
