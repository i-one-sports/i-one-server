import { Types } from 'mongoose';
import { MATCH_STATUS, REFEREE_MODE, REFEREE_STATUS, TournamentStatus } from '@app/common';
import { TournamentRefereesService } from './tournament-referees.service';

// Fix #2 (23 Dec): the "you're refereeing" status kept showing after the match ended.
describe('TournamentRefereesService.mine — active and live', () => {
  const me = new Types.ObjectId();
  const [cup, oldCup] = [new Types.ObjectId(), new Types.ObjectId()];
  const [pitchRef, doneRef, oldRef] = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()];
  const entry = (_id: Types.ObjectId, tournament: Types.ObjectId) => ({ _id, tournament, bookingId: new Types.ObjectId(), user: me, mode: REFEREE_MODE.OWN_PHONE, status: REFEREE_STATUS.ACCEPTED });
  const chain = <T>(v: T) => ({ select: () => chain(v), lean: () => chain(v), exec: async () => v });

  let open: unknown[];
  const matchFind = jest.fn(() => chain(open));
  const service = new TournamentRefereesService(
    { findRaw: () => ({ find: () => chain([{ _id: cup, name: 'Lekki Cup', status: TournamentStatus.LIVE }, { _id: oldCup, name: 'Old Cup', status: TournamentStatus.COMPLETED }]) }) } as never,
    {} as never,
    { forUser: async () => [entry(pitchRef, cup), entry(doneRef, cup), entry(oldRef, oldCup)] } as never,
    { findRaw: () => ({ find: matchFind }) } as never,
    {} as never,
    {} as never,
    {} as never,
  );
  jest.spyOn(service as unknown as { toPublic: () => object }, 'toPublic').mockImplementation(() => ({}));

  it('live match → active with the match; all its matches over → not active; tournament over → not active', async () => {
    const liveId = new Types.ObjectId();
    open = [
      { _id: liveId, referee: pitchRef, status: MATCH_STATUS.LIVE, label: 'Semi-final 1' },
      { _id: new Types.ObjectId(), referee: pitchRef, status: MATCH_STATUS.SCHEDULED, label: 'Final' },
      { _id: new Types.ObjectId(), referee: oldRef, status: MATCH_STATUS.SCHEDULED, label: 'Left over' },
    ];
    const rows = await service.mine(me.toString());
    expect(rows.map((r) => [r.active, r.liveMatch])).toEqual([
      [true, { matchId: liveId.toString(), label: 'Semi-final 1' }],
      [false, null], // every match it refereed is finished
      [false, null], // that tournament is over
    ]);
    expect(matchFind).toHaveBeenCalledTimes(1);
    expect(matchFind).toHaveBeenCalledWith({ referee: { $in: [pitchRef, doneRef, oldRef] }, status: { $in: [MATCH_STATUS.SCHEDULED, MATCH_STATUS.LIVE] } });
  });

  it('between matches: active, nothing live', async () => {
    open = [{ _id: new Types.ObjectId(), referee: pitchRef, status: MATCH_STATUS.SCHEDULED, label: 'Final' }];
    const [row] = await service.mine(me.toString());
    expect(row).toMatchObject({ active: true, liveMatch: null });
  });
});
