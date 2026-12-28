import { IsIn, IsMongoId } from 'class-validator';
import { VOTED_AWARDS, VotedAward } from '@app/common';

export class CastAwardVoteDto {
  @IsIn(VOTED_AWARDS)
  award: VotedAward;

  @IsMongoId()
  nomineeId: string;
}
