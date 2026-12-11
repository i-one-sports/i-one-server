import { ArrayMaxSize, ArrayMinSize, IsArray, IsDate, IsEnum, IsInt, IsMongoId, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { Type } from 'class-transformer';
import { PaymentMethod } from '@app/common';

export class RegisterTeamDto {
  @IsString()
  @MinLength(2)
  @MaxLength(40)
  name: string;
}

export class JoinTeamDto {
  @IsString()
  @Matches(/^[A-Za-z0-9]{4,12}$/, { message: 'Enter the team code you were given' })
  code: string;
}

// amount: kobo of the team's fee to cover (default: everything that's left).
export class PayEntryDto {
  @IsEnum(PaymentMethod)
  method: PaymentMethod;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100_000_000)
  amount?: number;
}

export class EntryQuoteQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100_000_000)
  amount?: number;
}

export class ExtendEntriesDto {
  @Type(() => Date)
  @IsDate()
  closesAt: Date;
}

// The captain enters a team that lives on (/teams) with a squad of its players.
export class EnterTournamentDto {
  @IsMongoId()
  teamId: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(30)
  @IsMongoId({ each: true })
  playerIds: string[];
}

export class EditSquadDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsMongoId({ each: true })
  add?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsMongoId({ each: true })
  remove?: string[];
}

export class AskCaptainDto {
  @IsMongoId()
  teamId: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;
}
