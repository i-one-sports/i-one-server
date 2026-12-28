import { lineupDueAt, lineupStatus, LineupStatus } from '../lineups/lineups';
import { MATCH_STATUS, Team, Tournament, TournamentMatch, TOURNAMENT_STAGE } from '@app/common';

// A match as anyone may see it (guests included): teams by name, no people.
export interface FixtureView {
  _id: string;
  stage: TOURNAMENT_STAGE;
  round: number;
  order: number;
  label: string;
  groupKey: string | null;
  teamOne: { _id: string; name: string; seed: number | null } | null;
  teamTwo: { _id: string; name: string; seed: number | null } | null;
  // While a side isn't known: the match it comes from (winner/loser), or a group place.
  teamOneFrom: { matchId: string; result: string } | { groupKey: string; place: number } | null;
  teamTwoFrom: { matchId: string; result: string } | { groupKey: string; place: number } | null;
  pitch: { bookingId: string; name: string | null };
  slotStart: string;
  slotEnd: string;
  // Set when moved to another day: show a red "Postponed" tag with `from` → slotStart.
  postponed: { from: string; at: string; reason: string | null } | null;
  status: MATCH_STATUS;
  score: { teamOne: number; teamTwo: number };
  winner: string | null;
  hasReferee: boolean;
  // Team sheets: due 30 minutes before kick-off.
  lineupDueAt: string;
  lineupStatus: { teamOne: LineupStatus; teamTwo: LineupStatus };
}

type Source = TournamentMatch['teamOneFrom'];
const source = (from: Source) =>
  !from ? null : from.match ? { matchId: from.match.toString(), result: String(from.result) } : { groupKey: String(from.groupKey), place: Number(from.place) };

export function toFixtureView(m: TournamentMatch, teams: Map<string, Team>, t: Pick<Tournament, 'pitches'>): FixtureView {
  const team = (id: TournamentMatch['teamOne'], seed?: number) => {
    if (!id) return null;
    return { _id: id.toString(), name: teams.get(id.toString())?.name ?? 'Team', seed: seed ?? null };
  };
  return {
    _id: m._id.toString(),
    stage: m.stage,
    round: m.round,
    order: m.order,
    label: m.label,
    groupKey: m.groupKey ?? null,
    teamOne: team(m.teamOne, m.teamOneSeed),
    teamTwo: team(m.teamTwo, m.teamTwoSeed),
    teamOneFrom: m.teamOne ? null : source(m.teamOneFrom),
    teamTwoFrom: m.teamTwo ? null : source(m.teamTwoFrom),
    pitch: { bookingId: m.bookingId.toString(), name: t.pitches.find((p) => p._id.equals(m.bookingId))?.name ?? null },
    slotStart: new Date(m.slotStart).toISOString(),
    slotEnd: new Date(m.slotEnd).toISOString(),
    postponed: m.postponedFrom
      ? { from: new Date(m.postponedFrom).toISOString(), at: new Date(m.postponedAt ?? m.postponedFrom).toISOString(), reason: m.postponeReason ?? null }
      : null,
    status: m.status,
    score: { teamOne: m.teamOneScore ?? 0, teamTwo: m.teamTwoScore ?? 0 },
    winner: m.winner ? m.winner.toString() : null,
    hasReferee: !!m.referee,
    lineupDueAt: lineupDueAt(m.slotStart).toISOString(),
    lineupStatus: { teamOne: lineupStatus(m.lineups?.teamOne), teamTwo: lineupStatus(m.lineups?.teamTwo) },
  };
}
