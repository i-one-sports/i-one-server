import { Types } from 'mongoose';
import { Lineup, SubstitutionKind, TournamentSubstitution } from '@app/common';
import { Side } from './lineups';

// Pure rules for referee substitutions (rolling subs) on a locked team sheet.
// A SWAP already rewrote the sheet's starters, so only SUBs are replayed here.

type Sheet = Pick<Lineup, 'starters' | 'subs'>;
type Change = Pick<TournamentSubstitution, 'kind' | 'team' | 'off' | 'on' | 'undoneBy'>;

const has = (list: Types.ObjectId[], id: Types.ObjectId) => list.some((x) => x.equals(id));
const live = (side: Side, changes: Change[]) => changes.filter((c) => c.team === side && c.kind === SubstitutionKind.SUB && !c.undoneBy);

// Who is on the pitch now: the starters, with each SUB applied in order.
export function onPitch(sheet: Sheet, side: Side, changes: Change[]): Types.ObjectId[] {
  const pitch = [...sheet.starters];
  for (const c of live(side, changes)) {
    const at = pitch.findIndex((p) => p.equals(c.off));
    if (at >= 0) pitch[at] = c.on;
  }
  return pitch;
}

// Who appeared: started, or came on at some point (LU-8).
export function appeared(sheet: Sheet, side: Side, changes: Change[]): Types.ObjectId[] {
  const out = [...sheet.starters];
  for (const c of live(side, changes)) if (!has(out, c.on)) out.push(c.on);
  return out;
}

// Why a change is refused (null = fine). `on` must be on this sheet and not
// on the pitch right now; `off` must be on the pitch right now.
export function subProblem(sheet: Sheet, side: Side, changes: Change[], off: Types.ObjectId, on: Types.ObjectId): { code: string; message: string } | null {
  if (off.equals(on)) return { code: 'SAME_PLAYER', message: 'The player going off and the player coming on must be different' };
  const pitch = onPitch(sheet, side, changes);
  if (!has(pitch, off)) return { code: 'NOT_ON_PITCH', message: "The player going off isn't on the pitch" };
  const onSheet = has(sheet.starters, on) || has(sheet.subs, on);
  if (!onSheet || has(pitch, on)) return { code: 'NOT_ON_BENCH', message: "The player coming on must be on this team sheet's bench" };
  return null;
}

// A no-show swap before kick-off: `off` (a starter) to the bench, `on` (a sub) starts.
export function swapProblem(sheet: Sheet, off: Types.ObjectId, on: Types.ObjectId): { code: string; message: string } | null {
  if (off.equals(on)) return { code: 'SAME_PLAYER', message: 'The player going off and the player coming on must be different' };
  if (!has(sheet.starters, off)) return { code: 'NOT_ON_PITCH', message: "The player swapped out isn't a starter" };
  if (!has(sheet.subs, on)) return { code: 'NOT_ON_BENCH', message: "The player swapped in must be one of this team sheet's subs" };
  return null;
}

export function swapped(sheet: Sheet, off: Types.ObjectId, on: Types.ObjectId): Sheet {
  return {
    starters: sheet.starters.map((p) => (p.equals(off) ? on : p)),
    subs: sheet.subs.map((p) => (p.equals(on) ? off : p)),
  };
}
