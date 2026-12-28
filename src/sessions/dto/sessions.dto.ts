import { IsDate, IsDateString, IsEnum, IsNotEmpty, IsNumber, IsOptional, IsString, Validate } from 'class-validator';
import { IsGeoPoint } from 'src/users/dto/user.dto';
import { ROTATION_FORMAT, WINNING_DECIDER } from '@app/common';

export class createSessionRequest {
  @IsNotEmpty()
  @IsNumber()
  setNumber: number;

  @IsNotEmpty()
  @IsNumber()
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
