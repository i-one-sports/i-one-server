import { IsMongoId, IsNotEmpty, IsOptional, IsPhoneNumber, IsString, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';

// Same fields as the session referee DTOs (src/referees/dto/referees.dto.ts),
// plus the pitch (`bookingId`: a booking from the tournament's `pitches`).
export class InviteTournamentRefereeDto {
  @IsMongoId()
  bookingId: string;

  @IsMongoId()
  @IsNotEmpty()
  userId: string;
}

export class DeviceTournamentRefereeDto {
  @IsMongoId()
  bookingId: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  guestName: string;

  // "+234 803 412 7788"; spaces are stripped before validation.
  @Transform(({ value }) => (typeof value === 'string' ? value.replace(/[\s-]/g, '') : value))
  @IsPhoneNumber('NG')
  guestPhone: string;
}

export class AssignTournamentRefereeDto {
  @IsOptional()
  @IsMongoId()
  refereeId?: string;
}
