import { Types } from 'mongoose';
import { SubstitutionKind } from '@app/common';
import { appeared, onPitch, subProblem, swapped, swapProblem } from './substitutions';

const str = (list: Types.ObjectId[]) => list.map(String);

describe('referee substitutions', () => {
  // Lekki Lions, 5-a-side: Ada, Bola, Chi, Dayo, Ese start; Femi, Gbenga on the bench.
  const [ada, bola, chi, dayo, ese, femi, gbenga] = Array.from({ length: 7 }, () => new Types.ObjectId());
  const sheet = { starters: [ada, bola, chi, dayo, ese], subs: [femi, gbenga] };
  const sub = (off: Types.ObjectId, on: Types.ObjectId, extra: { team?: 'teamOne' | 'teamTwo'; undoneBy?: string; kind?: SubstitutionKind } = {}) => ({
    kind: extra.kind ?? SubstitutionKind.SUB,
    team: extra.team ?? ('teamOne' as const),
    off,
    on,
    undoneBy: extra.undoneBy,
  });

  it('rolling: off, on, and back on again', () => {
    const changes = [sub(bola, gbenga), sub(chi, bola)];
    expect(str(onPitch(sheet, 'teamOne', changes))).toEqual(str([ada, gbenga, bola, dayo, ese]));
    expect(str(appeared(sheet, 'teamOne', changes))).toEqual(str([ada, bola, chi, dayo, ese, gbenga]));
  });

  it('ignores undone changes, the other side, and swaps', () => {
    const changes = [sub(bola, gbenga, { undoneBy: 'undo-1' }), sub(ada, femi, { team: 'teamTwo' }), sub(ese, femi, { kind: SubstitutionKind.SWAP })];
    expect(str(onPitch(sheet, 'teamOne', changes))).toEqual(str(sheet.starters));
    expect(str(appeared(sheet, 'teamOne', changes))).toEqual(str(sheet.starters));
  });

  it('subProblem', () => {
    const changes = [sub(bola, gbenga)];
    expect(subProblem(sheet, 'teamOne', changes, chi, femi)).toBeNull();
    expect(subProblem(sheet, 'teamOne', changes, gbenga, bola)).toBeNull(); // Bola comes back on
    expect(subProblem(sheet, 'teamOne', changes, bola, femi)?.code).toBe('NOT_ON_PITCH');
    expect(subProblem(sheet, 'teamOne', changes, chi, gbenga)?.code).toBe('NOT_ON_BENCH'); // already on
    expect(subProblem(sheet, 'teamOne', changes, chi, new Types.ObjectId())?.code).toBe('NOT_ON_BENCH'); // not on the sheet
    expect(subProblem(sheet, 'teamOne', changes, chi, new Types.ObjectId(chi.toString()))?.code).toBe('SAME_PLAYER');
  });

  it('a no-show swap: the starter goes to the bench, the sub starts', () => {
    expect(swapProblem(sheet, ese, femi)).toBeNull();
    expect(swapProblem(sheet, femi, gbenga)?.code).toBe('NOT_ON_PITCH');
    expect(swapProblem(sheet, ese, ada)?.code).toBe('NOT_ON_BENCH');
    expect(swapProblem(sheet, ese, ese)?.code).toBe('SAME_PLAYER');
    const next = swapped(sheet, ese, femi);
    expect(str(next.starters)).toEqual(str([ada, bola, chi, dayo, femi]));
    expect(str(next.subs)).toEqual(str([ese, gbenga]));
    expect(str(appeared(next, 'teamOne', []))).not.toContain(ese.toString());
  });
});
