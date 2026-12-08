import { IsBoolean, IsEnum, IsInt, IsOptional, Max, Min } from 'class-validator';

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
