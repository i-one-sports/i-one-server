// Who helps the session captain run a session: the first two players to
// join after them, in join order (`members` keeps join order). Never stored:
// if a deputy leaves, the next player to have joined moves up.
//
// Deputies share the game-day jobs with the captain (broadcast, end the
// session, referee, teams) and are asked, after the captain, to cover what's
// still unpaid in the pot at kick-off. Delete, cancel and reschedule stay
// with the captain and the pitch owner.
export const DEPUTY_COUNT = 2;

type Ref = string | { _id?: unknown; toString(): string } | null | undefined;

const idOf = (ref: Ref): string | null => {
  if (ref === null || ref === undefined) return null;
  if (typeof ref === 'object' && ref._id !== undefined && ref._id !== null) return String(ref._id);
  return String(ref);
};

export function sessionDeputies(session: { captain?: Ref; members?: Ref[] | null }): string[] {
  const captain = idOf(session.captain);
  return (session.members ?? [])
    .map(idOf)
    .filter((id): id is string => id !== null && id !== captain)
    .slice(0, DEPUTY_COUNT);
}

export function isSessionDeputy(session: { captain?: Ref; members?: Ref[] | null }, userId: string): boolean {
  return sessionDeputies(session).includes(userId);
}
