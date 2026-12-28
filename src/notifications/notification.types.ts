export enum NOTIFICATION_CHANNEL {
  PUSH = 'PUSH',
  EMAIL = 'EMAIL',
}

export enum NOTIFICATION_TYPE {
  SESSION_CREATED = 'SESSION_CREATED',
  SESSION_CONFIGURED = 'SESSION_CONFIGURED',
  SESSION_RESCHEDULED = 'SESSION_RESCHEDULED',
  WELCOME = 'WELCOME',
  EMAIL_VERIFICATION_OTP = 'EMAIL_VERIFICATION_OTP',
  PASSWORD_RESET = 'PASSWORD_RESET',
  VERIFICATION_SUBMITTED = 'VERIFICATION_SUBMITTED',
  VERIFICATION_APPROVED = 'VERIFICATION_APPROVED',
  VERIFICATION_REJECTED = 'VERIFICATION_REJECTED',
  SESSION_BROADCAST = 'SESSION_BROADCAST',
  ADMIN_BROADCAST = 'ADMIN_BROADCAST',
  SESSION_REMINDER = 'SESSION_REMINDER',
  REFEREE_INVITE = 'REFEREE_INVITE',
  MATCH_RESULT_REVIEW = 'MATCH_RESULT_REVIEW',
  SESSION_VOTE_OPEN = 'SESSION_VOTE_OPEN',
  SESSION_VOTE_RESULT = 'SESSION_VOTE_RESULT',
  BADGE_UNLOCKED = 'BADGE_UNLOCKED',
  // A paid session that isn't ready will be cancelled in 3 minutes.
  SESSION_AT_RISK = 'SESSION_AT_RISK',
  // A paid session was cancelled automatically (not ready 10 min after kick-off).
  SESSION_AUTO_CANCELLED = 'SESSION_AUTO_CANCELLED',
  // Joining closed 20 min before kick-off: here's your share of the pot.
  SESSION_LOCKED_SHARE = 'SESSION_LOCKED_SHARE',
  // The pot isn't full near kick-off: the captain, then deputy 1, then
  // deputy 2 are asked to cover what's left.
  SESSION_GAP_CAPTAIN = 'SESSION_GAP_CAPTAIN',
  SESSION_GAP_DEPUTY = 'SESSION_GAP_DEPUTY',
  // Confirmation that the user's account was deleted (Apple 5.1.1(v)).
  ACCOUNT_DELETED = 'ACCOUNT_DELETED',
  // A tournament organiser asked to use the owner's pitch.
  TOURNAMENT_BOOKING_REQUEST = 'TOURNAMENT_BOOKING_REQUEST',
  // An owner approved or declined the organiser's pitch request.
  TOURNAMENT_BOOKING_DECIDED = 'TOURNAMENT_BOOKING_DECIDED',
  // To a pitch owner: the organiser accepted or turned down their suggested
  // hours, or withdrew the request.
  TOURNAMENT_BOOKING_UPDATE = 'TOURNAMENT_BOOKING_UPDATE',
  // All pitches approved — the tournament is open for entries.
  TOURNAMENT_OPEN = 'TOURNAMENT_OPEN',
  // The organiser cancelled; owners' held slots are released.
  TOURNAMENT_CANCELLED = 'TOURNAMENT_CANCELLED',
  // Team entries and money: team ready / removed and refunded, entries
  // closed, money released to the organiser, cancelled with refunds (players).
  TOURNAMENT_ENTRY_UPDATE = 'TOURNAMENT_ENTRY_UPDATE',
  // A player asks their captain to enter the team (to the captain), and the
  // captain says "not this time" (to the players who asked).
  TOURNAMENT_ENTRY_REQUEST = 'TOURNAMENT_ENTRY_REQUEST',
  TOURNAMENT_ENTRY_REQUEST_DECLINED = 'TOURNAMENT_ENTRY_REQUEST_DECLINED',
  // Team sheets: reminders to the captain; a sheet is in / changed / final;
  // "you're starting / on the bench"; auto-filled at the deadline.
  TOURNAMENT_LINEUP_REMINDER = 'TOURNAMENT_LINEUP_REMINDER',
  TOURNAMENT_LINEUP = 'TOURNAMENT_LINEUP',
  // The schedule is out: a player's first match (team, opponent, time, pitch).
  TOURNAMENT_SCHEDULE = 'TOURNAMENT_SCHEDULE',
  // Award voting opened / closes in 4 hours / results are in (players + referees).
  TOURNAMENT_AWARDS_OPEN = 'TOURNAMENT_AWARDS_OPEN',
  TOURNAMENT_AWARDS_REMINDER = 'TOURNAMENT_AWARDS_REMINDER',
  TOURNAMENT_AWARDS_RESULT = 'TOURNAMENT_AWARDS_RESULT',
  // future types added here as new notifications are built
}

export interface PushNotificationParams {
  type: NOTIFICATION_TYPE;
  targetUserId: string;
  title: string;
  body: string;
  payload?: Record<string, any>;
}

export interface EmailNotificationParams {
  type: NOTIFICATION_TYPE;
  to: string;
  variables: Record<string, string | number | boolean | null>;
}

// Many emails of one type, sent in as few provider requests as possible.
// Each recipient's variables are substituted as text (same keys for all).
export interface EmailBatchParams {
  type: NOTIFICATION_TYPE;
  recipients: Array<{ to: string; variables: Record<string, string | number | boolean | null> }>;
}
