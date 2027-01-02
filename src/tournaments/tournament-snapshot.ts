import {
  AWARD_METHOD,
  AWARD_POLL_STATUS,
  PITCH_CITY,
  Team,
  Tournament,
  TournamentMatch,
  TournamentFeeMode,
  TournamentFormat,
  TournamentPitchDay,
  TournamentPitchDayStatus,
  TournamentPitchStatus,
  TournamentPrizeType,
  TournamentStatus,
  TournamentTeamStatus,
  TournamentAwardPoll,
  VotedAward,
} from '@app/common';
import { FixtureView, toFixtureView } from './fixtures/fixture-view';
import { fitShape, fitsOn, schedulePitches } from './fixtures/fits';
import { StandingTable, tablesFor } from './matches/standings';

// A registered team as anyone may see it: no people, just the name, how
// many players it has and how much of its entry fee is paid (kobo).
export interface TeamSummary {
  _id: string; // the entry (use it under /tournaments/:id/entries)
  teamId: string | null; // the team that lives on (/teams/:teamId)
  name: string;
  status: TournamentTeamStatus;
  players: number;
  minPlayers: number;
  maxPlayers: number;
  pool: { target: number; paid: number };
}

export const toTeamSummary = (team: Team): TeamSummary => ({
  _id: team._id.toString(),
  teamId: team.club?.toString() ?? null,
  name: team.name,
  status: team.status,
  players: team.players?.length ?? 0,
  minPlayers: team.minPlayers,
  maxPlayers: team.maxPlayers,
  pool: { target: team.pool.target, paid: team.pool.paid },
});

// The public view of a tournament: what the list, the detail page, guests
// and every SSE event get. No people (organiser, owners) and nothing about
// payments beyond the fee — safe for signed-out viewers.
export interface TournamentSnapshot {
  _id: string;
  name: string;
  description: string;
  rules: string;
  status: TournamentStatus;
  city: PITCH_CITY;
  format: TournamentFormat;
  teamCount: number;
  squadSize: number | null; // deprecated: squads have no fixed size
  playersPerSide: number;
  matchLengthMin: number;
  changeoverMin: number;
  groups: { count: number; advancePerGroup: number } | null;
  thirdPlaceMatch: boolean;
  days: Array<{ date: string; startTime: string; mustFinishBy: string; startsAt: string; endsAt: string }>;
  startsAt: string;
  endsAt: string;
  pitches: Array<{
    bookingId: string;
    locationId: string;
    name: string;
    hirePerHour: number | null; // kobo, display only; null = owner hasn't set a price
    hireTotal: number | null; // kobo, display only
    status: TournamentPitchStatus;
    days: BookingDayView[]; // this pitch's own days, each decided on its own
  }>;
  pitchHireTotal: number; // kobo, display only — the organiser pays owners directly
  // false when a pitch has no price yet: show "agree the price with the owner"
  pitchHireComplete: boolean;
  entry: { mode: TournamentFeeMode; amount: number; closesAt: string };
  prize: { type: TournamentPrizeType; places: Array<{ place: number; amount: number }>; description: string | null };
  teamsRegistered: number;
  spotsLeft: number;
  decisionDeadline: string | null;
  cancelledReason: string | null;
  // true once the organiser confirmed teams and the entry money was released to them.
  fundsReleased: boolean;
  // PENDING_PITCH_APPROVAL only (else null): how the owners' answers stand.
  // fits: every match fits on the days not declined (so once nothing is
  // waiting, on the approved days). false → "not enough pitch time: add a
  // pitch or a day, or move back to draft".
  approval: ApprovalSummary | null;
  // Teams still in the tournament, in registration order. Present on the
  // detail page and every live event; left out of lists.
  teams?: TeamSummary[];
  // true once the organiser published the schedule (SCHEDULED or later).
  fixturesPublished: boolean;
  // The published fixtures in play order (detail + live events only).
  fixtures?: FixtureView[];
  // League table or group tables, from finished and undisputed results
  // (detail + live events; empty for a straight knockout).
  standings?: StandingTable[];
  // Awards, once the tournament is COMPLETED (detail + live events). Vote
  // winners only after voting closes; details on GET /tournaments/:id/awards.
  awards?: AwardsSummary | null;
}

export interface AwardsSummary {
  status: AWARD_POLL_STATUS;
  opensAt: string;
  closesAt: string;
  champion: string | null; // team id
  runnerUp: string | null; // team id
  goldenBoot: string | null; // user id
  voted: Array<{ award: VotedAward; winner: string | null; method: AWARD_METHOD | null }>;
}

export function toAwardsSummary(poll: TournamentAwardPoll): AwardsSummary {
  const closed = poll.status === AWARD_POLL_STATUS.CLOSED;
  return {
    status: poll.status,
    opensAt: iso(poll.opensAt),
    closesAt: iso(poll.closesAt),
    champion: poll.champion?.toString() ?? null,
    runnerUp: poll.runnerUp?.toString() ?? null,
    goldenBoot: poll.goldenBoot?.toString() ?? null,
    voted: poll.ballots.map((b) => ({
      award: b.award,
      winner: closed ? (b.result?.winner?.toString() ?? null) : null,
      method: closed ? (b.result?.method ?? null) : null,
    })),
  };
}

const iso = (d: Date | string) => new Date(d).toISOString();

export interface ApprovalSummary {
  pendingDays: number; // waiting for an owner
  suggestedDays: number; // waiting for the organiser to answer other hours
  declinedDays: number;
  fits: boolean;
}

export function approvalSummary(t: Tournament): ApprovalSummary | null {
  if (t.status !== TournamentStatus.PENDING_PITCH_APPROVAL) return null;
  const days = (t.pitches ?? []).flatMap((p) => p.days ?? []);
  const count = (status: TournamentPitchDayStatus) => days.filter((d) => d.status === status).length;
  return {
    pendingDays: count(TournamentPitchDayStatus.PENDING),
    suggestedDays: count(TournamentPitchDayStatus.SUGGESTED),
    declinedDays: count(TournamentPitchDayStatus.DECLINED),
    fits: fitsOn(fitShape(t), schedulePitches(t.pitches ?? [])),
  };
}

export interface BookingDayView {
  date: string;
  startTime: string; // hours held now (asked, suggested or agreed)
  mustFinishBy: string;
  startsAt: string;
  endsAt: string;
  status: TournamentPitchDayStatus;
  askedStartTime: string | null; // set when the owner suggested other hours
  askedMustFinishBy: string | null;
  declineReason: string | null;
}

export const bookingDaysView = (days: TournamentPitchDay[]): BookingDayView[] =>
  days.map((d) => ({
    date: d.date,
    startTime: d.startTime,
    mustFinishBy: d.mustFinishBy,
    startsAt: iso(d.startsAt),
    endsAt: iso(d.endsAt),
    status: d.status,
    askedStartTime: d.askedStartTime ?? null,
    askedMustFinishBy: d.askedMustFinishBy ?? null,
    declineReason: d.declineReason ?? null,
  }));

const PUBLISHED = [TournamentStatus.SCHEDULED, TournamentStatus.LIVE, TournamentStatus.COMPLETED];
export const fixturesPublished = (status: TournamentStatus) => PUBLISHED.includes(status);

export function toTournamentSnapshot(t: Tournament, teams?: Team[], matches?: TournamentMatch[], awards?: TournamentAwardPoll | null): TournamentSnapshot {
  const published = fixturesPublished(t.status);
  const pitches = (t.pitches ?? []).map((p) => ({
    bookingId: p._id.toString(),
    locationId: p.location.toString(),
    name: p.name,
    hirePerHour: p.hirePerHour ?? null,
    hireTotal: p.hireTotal ?? null,
    status: p.status,
    days: bookingDaysView(p.days ?? []),
  }));
  const active = pitches.filter((p) => p.status !== TournamentPitchStatus.DECLINED);
  const teamsRegistered = t.registeredTeams?.length ?? 0;
  return {
    _id: t._id.toString(),
    name: t.name,
    description: t.description ?? '',
    rules: t.rules ?? '',
    status: t.status,
    city: t.city,
    format: t.format,
    teamCount: t.teamCount,
    squadSize: t.squadSize ?? null,
    playersPerSide: t.playersPerSide,
    matchLengthMin: t.matchLengthMin,
    changeoverMin: t.changeoverMin,
    groups: t.groups ? { count: t.groups.count, advancePerGroup: t.groups.advancePerGroup } : null,
    thirdPlaceMatch: t.thirdPlaceMatch === true,
    days: (t.days ?? []).map((d) => ({
      date: d.date,
      startTime: d.startTime,
      mustFinishBy: d.mustFinishBy,
      startsAt: iso(d.startsAt),
      endsAt: iso(d.endsAt),
    })),
    startsAt: iso(t.startsAt),
    endsAt: iso(t.endsAt),
    pitches,
    pitchHireTotal: active.reduce((sum, p) => sum + (p.hireTotal ?? 0), 0),
    pitchHireComplete: active.every((p) => p.hireTotal !== null),
    entry: { mode: t.entry.mode, amount: t.entry.amount, closesAt: iso(t.entry.closesAt) },
    prize: {
      type: t.prize.type,
      places: (t.prize.places ?? []).map((p) => ({ place: p.place, amount: p.amount })),
      description: t.prize.description ?? null,
    },
    teamsRegistered,
    spotsLeft: Math.max(0, t.teamCount - teamsRegistered),
    decisionDeadline: t.decisionDeadline ? iso(t.decisionDeadline) : null,
    cancelledReason: t.cancelledReason ?? null,
    fundsReleased: !!t.fundsReleasedAt,
    approval: approvalSummary(t),
    ...(teams && { teams: teams.map(toTeamSummary) }),
    fixturesPublished: published,
    ...(published && matches && teams && {
      fixtures: matches.map((m) => toFixtureView(m, new Map(teams.map((team) => [team._id.toString(), team])), t)),
      standings: tablesFor(matches, teams),
    }),
    ...(awards !== undefined && { awards: awards ? toAwardsSummary(awards) : null }),
  };
}
