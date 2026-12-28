import { Types } from 'mongoose';
import { ClubStatus } from '@app/common';
import { TeamRepository } from 'src/tournaments/teams.repository';
import { ClubsService } from './clubs.service';

// A query chain (find().select().session().lean().exec()) that resolves to `result`.
const chain = <T>(result: T) => {
  const c = { select: () => c, session: () => c, lean: () => c, exec: async () => result };
  return c;
};

const clubId = new Types.ObjectId();
const oldCaptain = new Types.ObjectId(); // "JP Test"
const paul = new Types.ObjectId(); // Paul Ayuk, a player in the club
const kess = new Types.ObjectId();
const discoveryPark = new Types.ObjectId();
const islandCup = new Types.ObjectId();
const [sambaAtDiscovery, sambaAtIsland] = [new Types.ObjectId(), new Types.ObjectId()];

describe('ClubsService', () => {
  const club = { _id: clubId, name: 'Samba Fc', status: ClubStatus.ACTIVE, captain: oldCaptain, players: [oldCaptain, paul, kess] };
  const clubs = { findById: jest.fn(async () => club), handOver: jest.fn(async () => club), removePlayer: jest.fn(async () => club) };
  let entriesFound: Array<{ _id: Types.ObjectId; tournamentId: Types.ObjectId }>;
  const entryFilters: unknown[] = [];
  const updateMany = jest.fn(() => chain({ modifiedCount: 1 }));
  const entries = {
    findRaw: () => ({
      updateMany,
      find: (filter: unknown) => {
        entryFilters.push(filter);
        return chain(entriesFound);
      },
    }),
    addPlayer: jest.fn(),
  };
  let running: Array<{ _id: Types.ObjectId; name: string }>;
  const tournaments = {
    findRaw: () => ({
      findById: (id: Types.ObjectId) => chain({ name: id.equals(discoveryPark) ? 'Discovery Park Tournament' : 'Island Cup' }),
      find: () => chain(running),
    }),
  };
  const connection = { transaction: jest.fn(async (fn: (tx: string) => Promise<void>) => fn('tx')) };
  const service = new ClubsService(clubs as never, entries as never, tournaments as never, {} as never, {} as never, connection as never);
  const view = jest.spyOn(service, 'view').mockResolvedValue({ _id: clubId.toString() } as never);

  beforeEach(() => {
    jest.clearAllMocks();
    entryFilters.length = 0;
    entriesFound = [];
    running = [];
  });

  describe('handOver — the new captain joins the tournament squads', () => {
    const handOver = () => service.handOver(clubId.toString(), oldCaptain.toString(), paul.toString());

    it('adds Paul to every active entry squad he is not in, inside the transaction', async () => {
      entriesFound = [
        { _id: sambaAtDiscovery, tournamentId: discoveryPark },
        { _id: sambaAtIsland, tournamentId: islandCup },
      ];
      entries.addPlayer.mockResolvedValue({ _id: sambaAtDiscovery });

      await handOver();

      expect(updateMany).toHaveBeenCalledWith({ club: clubId, active: true }, { $set: { captain: paul } }, { session: 'tx' });
      expect(entryFilters).toEqual([{ club: clubId, active: true, players: { $ne: paul } }]);
      expect(entries.addPlayer).toHaveBeenCalledWith(sambaAtDiscovery, paul, 'tx');
      expect(entries.addPlayer).toHaveBeenCalledWith(sambaAtIsland, paul, 'tx');
      expect(view).toHaveBeenCalled();
    });

    it('adds nobody when he is already in every squad', async () => {
      await handOver();
      expect(entries.addPlayer).not.toHaveBeenCalled();
    });

    it('is refused when he is already in another team in that tournament', async () => {
      entriesFound = [{ _id: sambaAtDiscovery, tournamentId: discoveryPark }];
      entries.addPlayer.mockRejectedValue(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));

      await expect(handOver()).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({
          message: 'The new captain is already in another team in Discovery Park Tournament',
          details: { code: 'CAPTAIN_IN_OTHER_ENTRY' },
        }),
      });
      expect(view).not.toHaveBeenCalled();
    });

    it('is refused when the squad is full', async () => {
      entriesFound = [{ _id: sambaAtDiscovery, tournamentId: discoveryPark }];
      entries.addPlayer.mockResolvedValue(null);

      await expect(handOver()).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ details: { code: 'SQUAD_FULL' } }) });
    });

    it('passes other database errors through', async () => {
      entriesFound = [{ _id: sambaAtDiscovery, tournamentId: discoveryPark }];
      entries.addPlayer.mockRejectedValue(new Error('network'));
      await expect(handOver()).rejects.toThrow('network');
    });
  });

  describe('removePlayer — says which tournament squads still have them', () => {
    const remove = () => service.removePlayer(clubId.toString(), oldCaptain.toString(), kess.toString());

    it('lists the running tournaments whose squad still has the player', async () => {
      entriesFound = [
        { _id: sambaAtDiscovery, tournamentId: discoveryPark },
        { _id: sambaAtIsland, tournamentId: islandCup }, // finished: not listed
      ];
      running = [{ _id: discoveryPark, name: 'Discovery Park Tournament' }];

      await expect(remove()).resolves.toEqual({
        removed: true,
        stillInSquads: [{ tournamentId: discoveryPark.toString(), name: 'Discovery Park Tournament', entryId: sambaAtDiscovery.toString() }],
      });
      expect(entryFilters).toEqual([{ club: clubId, active: true, players: kess }]);
    });

    it('an empty list when they are in no squad', async () => {
      await expect(remove()).resolves.toEqual({ removed: true, stillInSquads: [] });
    });
  });
});

describe('TeamRepository.findActiveForPlayer', () => {
  it('finds the team you captain even when you are not in its squad', async () => {
    const findOne = jest.fn(() => chain(null));
    const repo = new TeamRepository({ findOne } as never);
    const [tournamentId, userId] = [new Types.ObjectId(), new Types.ObjectId()];

    await repo.findActiveForPlayer(tournamentId, userId);

    expect(findOne).toHaveBeenCalledWith({ tournamentId, active: true, $or: [{ players: userId }, { captain: userId }] });
  });
});

