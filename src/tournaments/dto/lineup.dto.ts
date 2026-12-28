import { ArrayMaxSize, ArrayMinSize, IsArray, IsMongoId, IsOptional } from 'class-validator';
import { CLUB_MAX_PLAYERS } from '@app/common';

// Starters: exactly playersPerSide (checked in the service). Subs: any number, may be empty.
export class SubmitLineupDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(CLUB_MAX_PLAYERS)
  @IsMongoId({ each: true })
  starters: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(CLUB_MAX_PLAYERS)
  @IsMongoId({ each: true })
  subs?: string[];
}
