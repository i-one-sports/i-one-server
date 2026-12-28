import { Types } from 'mongoose';
import { isSessionDeputy, sessionDeputies } from './session-roles';

describe('session deputies', () => {
  const [captain, a, b, c] = [1, 2, 3, 4].map(() => new Types.ObjectId());

  it('are the first two to join after the captain, in join order', () => {
    expect(sessionDeputies({ captain, members: [captain, a, b, c] })).toEqual([a.toString(), b.toString()]);
  });

  it('skip the captain wherever they are in the list', () => {
    expect(sessionDeputies({ captain: captain.toString(), members: [a, captain, b, c] })).toEqual([a.toString(), b.toString()]);
  });

  it('move up when one leaves', () => {
    expect(sessionDeputies({ captain, members: [captain, b, c] })).toEqual([b.toString(), c.toString()]);
  });

  it('work with populated members', () => {
    expect(sessionDeputies({ captain: { _id: captain }, members: [{ _id: captain }, { _id: a }] })).toEqual([a.toString()]);
  });

  it('a later joiner is not a deputy', () => {
    const session = { captain, members: [captain, a, b, c] };
    expect(isSessionDeputy(session, b.toString())).toBe(true);
    expect(isSessionDeputy(session, c.toString())).toBe(false);
  });
});
