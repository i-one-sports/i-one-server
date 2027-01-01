import { SubstitutionReason } from '@app/common';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsEnum, IsIn, IsInt, IsMongoId, IsOptional, IsString, Length, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;

// Organiser settles a result: confirm it as it stands, or correct the score.
export class ResolveResultDto {
  @IsOptional()
  @IsBoolean()
  confirm?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(99)
  teamOneScore?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(99)
  teamTwoScore?: number;

  // A corrected knockout draw: who won the penalties.
  @IsOptional()
  @IsEnum(['teamOne', 'teamTwo'])
  penaltyWinner?: 'teamOne' | 'teamTwo';

  // The scoreVersion the organiser's screen showed; refused (409) if it moved.
  @IsOptional()
  @IsInt()
  @Min(0)
  expectedScoreVersion?: number;
}

// Organiser, after full time: a goal the referee missed.
export class AddGoalDto {
  @IsEnum(['teamOne', 'teamTwo'])
  team: 'teamOne' | 'teamTwo';

  @IsOptional()
  @IsMongoId()
  playerId?: string;

  @IsOptional()
  @IsMongoId()
  assistedBy?: string;

  @IsInt()
  @Min(0)
  expectedScoreVersion: number;

  // Only when the goal leaves a knockout match drawn.
  @IsOptional()
  @IsEnum(['teamOne', 'teamTwo'])
  penaltyWinner?: 'teamOne' | 'teamTwo';
}

// Organiser, after full time: change a goal's scorer or assist, or move it
// to the other side. Left out: unchanged. null: cleared.
export class ChangeGoalDto {
  @IsOptional()
  @IsEnum(['teamOne', 'teamTwo'])
  team?: 'teamOne' | 'teamTwo';

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsMongoId()
  playerId?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsMongoId()
  assistedBy?: string | null;

  @IsInt()
  @Min(0)
  expectedScoreVersion: number;

  @IsOptional()
  @IsEnum(['teamOne', 'teamTwo'])
  penaltyWinner?: 'teamOne' | 'teamTwo';
}

// Organiser, after full time: a goal that shouldn't count (query string).
export class RemoveGoalDto {
  @Type(() => Number)
  @IsInt()
  @Min(0)
  expectedScoreVersion: number;

  @IsOptional()
  @IsEnum(['teamOne', 'teamTwo'])
  penaltyWinner?: 'teamOne' | 'teamTwo';
}

export class WalkoverDto {
  @IsEnum(['teamOne', 'teamTwo'])
  winner: 'teamOne' | 'teamTwo';
}

export class RescheduleDto {
  @IsInt()
  @Min(1)
  @Max(240)
  delayMin: number;
}

// Organiser: move a whole day's unplayed matches (fromDate) or picked
// matches (matchIds) — exactly one of the two — to another day, from
// startTime (Lagos time). mustFinishBy is needed when toDate isn't one of
// the pitch's days yet; on a day it already has, its booked hours apply.
export class PostponeDto {
  @ValidateIf((o: PostponeDto) => o.matchIds === undefined)
  @Matches(DATE, { message: 'fromDate must be YYYY-MM-DD' })
  fromDate?: string;

  @ValidateIf((o: PostponeDto) => o.fromDate === undefined)
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ArrayUnique()
  @IsMongoId({ each: true })
  matchIds?: string[];

  @Matches(DATE, { message: 'toDate must be YYYY-MM-DD' })
  toDate: string;

  @Matches(CLOCK, { message: 'startTime must be HH:mm' })
  startTime: string;

  @IsOptional()
  @Matches(CLOCK, { message: 'mustFinishBy must be HH:mm' })
  mustFinishBy?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}

// Referee: one player off, one on (a substitution, or a no-show swap before kick-off).
export class SubstitutionDto {
  // Created on the phone once per tap and reused on every retry of that tap.
  @IsString()
  @Length(8, 64)
  eventId: string;

  @IsIn(['teamOne', 'teamTwo'])
  team: 'teamOne' | 'teamTwo';

  @IsMongoId()
  off: string;

  @IsMongoId()
  on: string;

  // Why `off` went off: INJURY or TACTICAL (optional).
  @IsOptional()
  @IsEnum(SubstitutionReason)
  reason?: SubstitutionReason;
}

// Referee: take back the team's latest substitution.
export class UndoSubstitutionDto {
  @IsString()
  @Length(8, 64)
  eventId: string;

  @IsIn(['teamOne', 'teamTwo'])
  team: 'teamOne' | 'teamTwo';
}
