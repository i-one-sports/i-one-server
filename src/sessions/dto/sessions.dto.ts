import { IsDate, IsDateString, IsEnum, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, Min, Validate } from 'class-validator';
import { IsGeoPoint } from 'src/users/dto/user.dto';
import { ROTATION_FORMAT, WINNING_DECIDER } from '@app/common';

export class createSessionRequest {
  // The most players allowed (e.g. 24), so the pitch isn't overrun. Required,
  // unless an older app sends `setNumber` instead (then playersPerTeam × setNumber).
  @IsOptional()
  @IsInt()
  @Min(2)
  maxPlayers?: number;

  // Older apps only: a fixed number of teams. Kept as the most teams to make.
  @IsOptional()
  @IsInt()
  @Min(2)
  setNumber?: number;

  @IsNotEmpty()
  @IsInt()
  @Min(1)
  playersPerTeam: number;

  @IsNotEmpty()
  @IsNumber()
  timeDuration: number;

  @IsNotEmpty()
  @IsNumber()
  minsPerSet: number;

  @IsNotEmpty()
  @IsDateString()
  startTime: Date;

  @IsEnum(WINNING_DECIDER)
  winningDecider: WINNING_DECIDER;

  @IsOptional()
  @IsEnum(ROTATION_FORMAT)
  rotationFormat?: ROTATION_FORMAT;
}

export class BroadcastSessionMessageDto {
  @IsNotEmpty()
  @IsString()
  title: string;

  @IsNotEmpty()
  @IsString()
  body: string;
}

// "I'm here": the phone's position, checked against the pitch (within 300 m).
export class CheckInDto {
  @Validate(IsGeoPoint)
  location: { type?: 'Point'; coordinates: [number, number] };
}
