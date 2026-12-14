import { GUARDS_METADATA } from '@nestjs/common/constants';
import { CanViewSessionPaymentsGuard } from 'src/billing/guards/can-view-session-payments.guard';
import { MatchesController } from './matches.controller';

describe('MatchesController', () => {
  // The guard lets in session members, the pitch owner and super-admin only
  // (its rules are tested in session-payment.service.spec). Without it any
  // signed-in user could create game 1 of any session.
  it('POST /matches/matchup/:sessionId is limited to people in the session', () => {
    const guards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, MatchesController.prototype.matchUp) ?? [];
    expect(guards).toContain(CanViewSessionPaymentsGuard);
  });
});
