import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsBoolean,
  IsDate,
  IsEnum,
  IsIn,
  IsInt,
  IsMongoId,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { PartialType } from '@nestjs/swagger';
import { PITCH_CITY, TournamentFeeMode, TournamentFormat, TournamentPitchStatus, TournamentPrizeType } from '@app/common';

const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;

export class TournamentDayDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be YYYY-MM-DD' })
  date: string;

  @Matches(CLOCK, { message: 'startTime must be HH:mm' })
  startTime: string;

  // At or before startTime means the day runs past midnight.
  @Matches(CLOCK, { message: 'mustFinishBy must be HH:mm' })
  mustFinishBy: string;
}

export class TournamentGroupsDto {
  @IsInt()
  @Min(2)
  @Max(8)
  count: number;

  @IsInt()
  @Min(1)
  advancePerGroup: number;
}

// The shape every format-dependent check needs; shared by the estimate and
// create so the form preview and the saved tournament agree.
export class TournamentFormatDto {
  @IsEnum(TournamentFormat)
  format: TournamentFormat;

  @IsInt()
  @Min(2)
  @Max(32)
  teamCount: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => TournamentGroupsDto)
  groups?: TournamentGroupsDto;

  @IsOptional()
  @IsBoolean()
  thirdPlaceMatch?: boolean;

  // Whole match in minutes, e.g. 30 for 2 × 15.
  @IsInt()
  @Min(5)
  @Max(180)
  matchLengthMin: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(60)
  changeoverMin?: number;
}

// One pitch and the days the organiser wants it ("your playing days at
// Lakowe Turf"). Each day is decided by the pitch owner on its own.
export class TournamentPitchRequestDto {
  @IsMongoId()
  locationId: string;

  @ValidateNested({ each: true })
  @Type(() => TournamentDayDto)
  @ArrayMinSize(1)
  @ArrayMaxSize(14)
  days: TournamentDayDto[];
}

export class EstimateTournamentDto extends TournamentFormatDto {
  // The tournament's days. Required unless `pitches` is sent (then they're
  // worked out from the pitches' days).
  @ValidateIf((o: EstimateTournamentDto) => o.pitches === undefined)
  @ValidateNested({ each: true })
  @Type(() => TournamentDayDto)
  @ArrayMinSize(1)
  @ArrayMaxSize(14)
  days?: TournamentDayDto[];

  // How many pitches the organiser has picked so far (shows options up to it).
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(16)
  pitchCount?: number;

  // The pitches picked so far with their own days: `pickedFits` then says
  // whether every match fits on exactly these.
  @IsOptional()
  @ValidateNested({ each: true })
  @Type(() => TournamentPitchRequestDto)
  @ArrayMinSize(1)
  @ArrayMaxSize(16)
  pitches?: TournamentPitchRequestDto[];
}

export class TournamentEntryDto {
  @IsEnum(TournamentFeeMode)
  mode: TournamentFeeMode;

  // Kobo per team; 0 when FREE.
  @IsInt()
  @Min(0)
  amount: number;

  @Type(() => Date)
  @IsDate()
  closesAt: Date;
}

export class TournamentPrizePlaceDto {
  @IsIn([1, 2, 3])
  place: number;

  // Kobo. Display only.
  @IsInt()
  @Min(1)
  amount: number;
}

export class TournamentPrizeDto {
  @IsEnum(TournamentPrizeType)
  type: TournamentPrizeType;

  @IsOptional()
  @ValidateNested({ each: true })
  @Type(() => TournamentPrizePlaceDto)
  @ArrayMaxSize(3)
  places?: TournamentPrizePlaceDto[];

  @IsOptional()
  @IsString()
  @MaxLength(200)
  description?: string;
}

export class CreateTournamentDto extends TournamentFormatDto {
  @IsString()
  @MaxLength(80)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;

  // Free text: "Rolling subs. 2 yellows = 1 match ban. Kick-off 5 min after the slot."
  @IsOptional()
  @IsString()
  @MaxLength(5000)
  rules?: string;

  // Deprecated: squads have no fixed size (up to a team's 30 players).
  // Still accepted from older apps and stored if sent; never enforced.
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  squadSize?: number;

  @IsInt()
  @Min(1)
  @Max(11)
  playersPerSide: number;

  // Where the tournament is listed (T01's city chip). Picked pitches that
  // have a city must be in it.
  @IsEnum(PITCH_CITY, { message: `city must be one of: ${Object.values(PITCH_CITY).join(', ')}` })
  city: PITCH_CITY;

  // Any listed pitches, picked the same way as for a session, each with its
  // own days. Send this, or the older pitchIds + days (every pitch on every
  // day), not both.
  @ValidateIf((o: CreateTournamentDto) => o.pitches !== undefined || (o.pitchIds === undefined && o.days === undefined))
  @ValidateNested({ each: true })
  @Type(() => TournamentPitchRequestDto)
  @ArrayMinSize(1)
  @ArrayMaxSize(16)
  pitches?: TournamentPitchRequestDto[];

  // Older shape, kept for one release: every pitch in pitchIds on every day.
  @ValidateIf((o: CreateTournamentDto) => o.pitches === undefined)
  @IsMongoId({ each: true })
  @ArrayUnique()
  @ArrayMinSize(1)
  @ArrayMaxSize(16)
  pitchIds?: string[];

  @ValidateIf((o: CreateTournamentDto) => o.pitches === undefined)
  @ValidateNested({ each: true })
  @Type(() => TournamentDayDto)
  @ArrayMinSize(1)
  @ArrayMaxSize(14)
  days?: TournamentDayDto[];

  @ValidateNested()
  @Type(() => TournamentEntryDto)
  entry: TournamentEntryDto;

  @ValidateNested()
  @Type(() => TournamentPrizeDto)
  prize: TournamentPrizeDto;
}

// In DRAFT anything can change; once submitted only name, description and
// prize (enforced in the service).
export class UpdateTournamentDto extends PartialType(CreateTournamentDto) {}

export class CancelTournamentDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class DeclineBookingDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class ListTournamentsQueryDto {
  @IsOptional()
  @IsEnum(TournamentFormat)
  format?: TournamentFormat;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be YYYY-MM-DD' })
  date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  q?: string;

  @IsOptional()
  @IsEnum(PITCH_CITY, { message: `city must be one of: ${Object.values(PITCH_CITY).join(', ')}` })
  city?: PITCH_CITY;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

export class OwnerBookingsQueryDto {
  @IsOptional()
  @IsEnum(TournamentPitchStatus)
  status?: TournamentPitchStatus;
}

export enum DayDecision {
  APPROVE = 'APPROVE',
  DECLINE = 'DECLINE',
  SUGGEST = 'SUGGEST', // other hours that day
}

// One day of a booking, as the owner answers it on the Tournament Request screen.
export class DayDecisionDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be YYYY-MM-DD' })
  date: string;

  @IsEnum(DayDecision)
  decision: DayDecision;

  // DECLINE: optional reason shown to the organiser ("Christmas Day").
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;

  // SUGGEST: the hours the owner can offer instead (Lagos time).
  @ValidateIf((o: DayDecisionDto) => o.decision === DayDecision.SUGGEST)
  @Matches(CLOCK, { message: 'startTime must be HH:mm' })
  startTime?: string;

  @ValidateIf((o: DayDecisionDto) => o.decision === DayDecision.SUGGEST)
  @Matches(CLOCK, { message: 'mustFinishBy must be HH:mm' })
  mustFinishBy?: string;
}

export class DecideBookingDto {
  @ValidateNested({ each: true })
  @Type(() => DayDecisionDto)
  @ArrayMinSize(1)
  @ArrayMaxSize(14)
  days: DayDecisionDto[];
}

// The organiser's answer to an owner's suggested hours for one day.
export class SuggestionResponseDto {
  @IsMongoId()
  bookingId: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be YYYY-MM-DD' })
  date: string;

  @IsBoolean()
  accept: boolean;
}

export class AnswerSuggestionsDto {
  @ValidateNested({ each: true })
  @Type(() => SuggestionResponseDto)
  @ArrayMinSize(1)
  @ArrayMaxSize(224)
  responses: SuggestionResponseDto[];
}
