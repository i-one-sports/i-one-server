import { IsBoolean, IsEnum, IsIn, IsInt, IsMongoId, IsOptional, IsString, Length, Max, Min } from 'class-validator';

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
}

// Referee: take back the team's latest substitution.
export class UndoSubstitutionDto {
  @IsString()
  @Length(8, 64)
  eventId: string;

  @IsIn(['teamOne', 'teamTwo'])
  team: 'teamOne' | 'teamTwo';
}
