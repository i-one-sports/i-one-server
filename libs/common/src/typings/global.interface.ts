import { Types } from "mongoose";

export interface TokenPayload {
  userId: string;
}

export interface SessionI {
  location: LocationI;
  playersPerTeam: number;
  setNumber: number;
  minsPerSet: number;
  timeDuration: number;
  startTime: Date;
  stopTime: Date;
  winningDecider: string;
  inProgress: boolean;
  finished: boolean;
  captain: UserI;
  members: UserI[];
  maxNumber: number;
  isFull: boolean;
}

export interface LocationI {}

export interface UserI {
  nickname: string;
}

export interface GoalScorerI {
  player: UserI & { _id: string };
  team: 'teamOne' | 'teamTwo';
}

export interface MatchI {
  teamOne: SetI;
  teamTwo: SetI;
  teamOneScore: number;
  teamTwoScore: number;
  isStarted: boolean;
  session: SessionI;
  goalScorers: GoalScorerI[];
}

export interface SetI {
  name: string;
}

export enum UploadType {
  PITCH = 'pitches',
  USER_AVATAR = 'users',
  AVATAR = 'avatars',
  DOCUMENT_FRONT = 'documents_front',
  DOCUMENT_BACK = 'documents_back',
  LOCATION_PICTURE = 'location_pictures'
  // RESOURCE_AVATAR = 'resources'
}

// Tournament lifecycle. Legal moves live in TournamentStateService.
export enum TournamentStatus {
  DRAFT = 'DRAFT',
  PENDING_PITCH_APPROVAL = 'PENDING_PITCH_APPROVAL',
  OPEN = 'OPEN',
  AWAITING_DECISION = 'AWAITING_DECISION',
  TEAMS_LOCKED = 'TEAMS_LOCKED',
  SCHEDULED = 'SCHEDULED',
  LIVE = 'LIVE',
  COMPLETED = 'COMPLETED',
  CANCELLED = 'CANCELLED',
}

export enum TournamentFormat {
  KNOCKOUT = 'KNOCKOUT',
  LEAGUE = 'LEAGUE',
  GROUPS_KNOCKOUT = 'GROUPS_KNOCKOUT',
}

// Only the team entry fee moves through the app; pitch hire and prizes are
// shown to players but settled offline between organiser, owners and winners.
export enum TournamentFeeMode {
  FREE = 'FREE',
  PER_TEAM = 'PER_TEAM',
}

export enum TournamentPrizeType {
  WINNER_TAKES_ALL = 'WINNER_TAKES_ALL',
  TOP_THREE = 'TOP_THREE',
  OTHER = 'OTHER',
}

export enum TournamentPitchStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  DECLINED = 'DECLINED',
}

// One day of a pitch booking. SUGGESTED: the owner offered other hours and
// the organiser hasn't answered yet.
export enum TournamentPitchDayStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  DECLINED = 'DECLINED',
  SUGGESTED = 'SUGGESTED',
  // Was APPROVED; every match on it moved to another day (postpone), so the
  // pitch is free for sessions again.
  RELEASED = 'RELEASED',
}

export interface MatchScoreUpdateEvent {
  type?: 'score';
  matchId: string | Types.ObjectId;
  sessionId?: string | Types.ObjectId;
  locationId?: string | Types.ObjectId;
  teamOne: {
    id: string | Types.ObjectId;
    name: string;
  };
  teamTwo: {
    id: string | Types.ObjectId;
    name: string;
  };
  teamOneScore: number;
  teamTwoScore: number;
  latestScorer?: {
    player: string | Types.ObjectId;
    team: 'teamOne' | 'teamTwo';
  };
  // The match's scoreVersion after this change, so any phone can make its
  // next score change without reloading.
  scoreVersion?: number;
}

type TeamRef = { id: string | Types.ObjectId; name: string };

// Match lifecycle, sent on the same streams as score updates.
export type MatchLifecycleEvent =
  | {
      type: 'match_started';
      matchId: string | Types.ObjectId;
      sessionId: string | Types.ObjectId;
      sequence: number;
      teamOne: TeamRef;
      teamTwo: TeamRef;
      referee: string | Types.ObjectId | null;
      startedAt: Date;
    }
  | {
      type: 'match_finished';
      matchId: string | Types.ObjectId;
      sessionId: string | Types.ObjectId;
      sequence: number;
      teamOne: TeamRef;
      teamTwo: TeamRef;
      teamOneScore: number;
      teamTwoScore: number;
      scoreVersion: number;
      winner: string | Types.ObjectId | null;
      decidedBy: string;
      penaltyWinner?: 'teamOne' | 'teamTwo';
      resultStatus: string;
      // The game created to follow it; null when the session's time is up.
      next: {
        matchId: string | Types.ObjectId;
        sequence: number;
        teamOne: TeamRef;
        teamTwo: TeamRef;
        referee: string | Types.ObjectId | null;
      } | null;
    }
  | {
      type: 'referee_changed';
      matchId: string | Types.ObjectId;
      sessionId: string | Types.ObjectId;
      // The new referee's roster entry; null = the match is now unofficiated.
      referee: string | Types.ObjectId | null;
      by: string | Types.ObjectId;
    }
  | {
      // A player was lent to a short team for this game, or the loan undone.
      type: 'lent_changed';
      matchId: string | Types.ObjectId;
      sessionId: string | Types.ObjectId;
      lent: Array<{ userId: string | Types.ObjectId; team: 'teamOne' | 'teamTwo'; from: string | Types.ObjectId | null }>;
      short: { teamOne: number; teamTwo: number };
      by: string | Types.ObjectId;
    };

export type MatchStreamEvent = MatchScoreUpdateEvent | MatchLifecycleEvent;

export type TournamentEventType =
  | 'status.changed'
  | 'details.updated'
  | 'pitch.updated'
  | 'registration.updated'
  | 'pool.updated'
  | 'team.confirmed'
  | 'fixtures.published'
  | 'match.updated'
  | 'standings.updated'
  | 'bracket.updated'
  | 'schedule.shifted'
  | 'schedule.postponed'
  | 'awards.updated'
  | 'result.corrected'
  | 'lineup.updated'
  | 'lineups.locked';

// Broadcast over Redis pub/sub → SSE on the tournament channel. Every event
// carries the full public snapshot (not a diff), so a viewer that missed
// events is correct again after the next one.
export interface TournamentUpdateEvent<TSnapshot = unknown> {
  tournamentId: string;
  event: TournamentEventType;
  status: TournamentStatus;
  snapshot: TSnapshot;
  at: string; // ISO time the change was published
}