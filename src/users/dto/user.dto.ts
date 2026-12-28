import {
  LOCATION_PRICING_OPTION,
  LOCATION_TIER,
  LocationCoordinates,
  PLAYER_POSITION,
  USER_ROLE,
} from '@app/common';
import {
  IsString,
  IsEmail,
  IsNotEmpty,
  IsPhoneNumber,
  IsInt,
  IsNumber,
  MinLength,
  IsBoolean,
  IsDateString,
  IsOptional,
  IsEnum,
  Equals,
  IsArray,
  IsIn,
  Min,
  ValidateIf,
  ValidateNested,
  Matches,
  Validate,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import { Type } from 'class-transformer';

// A player's saved location: { type?: 'Point', coordinates: [lng, lat] }.
// Checked as a whole rather than as a nested DTO, so extra keys an older
// app may send inside it are ignored (as they always were) instead of
// being refused by forbidNonWhitelisted. Without this check a malformed
// point reaches the 2dsphere index and fails as a 500.
@ValidatorConstraint({ name: 'isGeoPoint' })
export class IsGeoPoint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (typeof value !== 'object' || value === null) return false;
    const { type, coordinates } = value as { type?: unknown; coordinates?: unknown };
    if (type !== undefined && type !== 'Point') return false;
    if (!Array.isArray(coordinates) || coordinates.length !== 2) return false;
    const [lng, lat] = coordinates as unknown[];
    return (
      typeof lng === 'number' && Number.isFinite(lng) && lng >= -180 && lng <= 180 &&
      typeof lat === 'number' && Number.isFinite(lat) && lat >= -90 && lat <= 90
    );
  }

  defaultMessage(): string {
    return 'location must be { "type": "Point", "coordinates": [lng, lat] } with lng -180..180 and lat -90..90';
  }
}

export class UpdateUserDto {
  @IsString()
  @IsOptional()
  firstName?: string;

  @IsString()
  @IsOptional()
  lastName?: string;

  @IsString()
  @IsOptional()
  nickname?: string;

  @IsString()
  @IsOptional()
  avatar?: string;

  @IsString()
  @IsOptional()
  address?: string;

  @IsString()
  @IsPhoneNumber('NG')
  @IsOptional()
  phoneNumber?: string;

  @IsEnum(PLAYER_POSITION)
  @IsOptional()
  position?: PLAYER_POSITION;

  @IsOptional()
  @Validate(IsGeoPoint)
  location?: LocationCoordinates;

  @IsNumber()
  @IsOptional()
  height?: number;

  @IsDateString()
  @IsOptional()
  dateOfBirth?: Date;
}

export class RegisterDeviceTokenDto {
  @IsString()
  @IsNotEmpty()
  fcmToken: string;
}

export class registerUserRequest {
  @IsString()
  @IsNotEmpty()
  firstName: string;

  @IsString()
  @IsNotEmpty()
  lastName: string;

  @IsEmail()
  @IsNotEmpty()
  email: string;

  @IsString()
  @IsNotEmpty()
  nickname: string;

  @IsString()
  @IsOptional()
  avatar?: string;

  @IsString()
  @IsNotEmpty()
  password: string;

  @ValidateIf(
    (_request, value) => value !== undefined && value !== null && value !== '',
  )
  @IsString()
  address?: string;

  @ValidateIf(
    (_request, value) => value !== undefined && value !== null && value !== '',
  )
  @IsString()
  @IsPhoneNumber('NG')
  phoneNumber?: string;

  @IsEnum(PLAYER_POSITION)
  @IsNotEmpty()
  position: PLAYER_POSITION; // GK, DF, MF, FW, ST

  // Optional: the app asks for location permission after sign-up instead.
  @IsOptional()
  @Validate(IsGeoPoint)
  location?: LocationCoordinates;

  @IsBoolean()
  @IsOptional()
  isOwner?: boolean;

  @IsNumber()
  @IsOptional()
  height?: number;

  @ValidateIf(
    (_request, value) => value !== undefined && value !== null && value !== '',
  )
  @IsDateString()
  dateOfBirth?: Date;
}

export class RegisterOwnerUserDto {
  @IsString()
  @IsNotEmpty()
  firstName: string;

  @IsString()
  @IsNotEmpty()
  lastName: string;

  @IsEmail()
  @IsNotEmpty()
  email: string;

  @IsString()
  @IsOptional()
  nickname?: string;

  @IsString()
  @IsOptional()
  role?: string;

  @IsString()
  @MinLength(6)
  @IsNotEmpty()
  password: string;

  @ValidateIf(
    (_request, value) => value !== undefined && value !== null && value !== '',
  )
  @IsString()
  @IsPhoneNumber('NG')
  phoneNumber?: string;
}

export class RegisterOwnerLocationCoordinatesDto {
  @IsIn(['Point'])
  @IsOptional()
  type?: 'Point';

  @IsArray()
  @IsNumber({}, { each: true })
  coordinates: [number, number];
}

export class RegisterOwnerLocationDto {
  @Matches(/^([01]\d|2[0-3]):([0-5]\d)$/, {
    message: 'openingHour must be in HH:mm format',
  })
  @IsNotEmpty()
  openingHour: string;

  @Matches(/^([01]\d|2[0-3]):([0-5]\d)$/, {
    message: 'closingHour must be in HH:mm format',
  })
  @IsNotEmpty()
  closingHour: string;

  @IsString()
  @IsNotEmpty()
  name: string;

  @IsString()
  @IsNotEmpty()
  address: string;

  @IsString()
  @IsOptional()
  pitchMax?: string;

  @IsString()
  @IsOptional()
  pitchSize?: string;

  @IsEnum(LOCATION_TIER)
  @IsNotEmpty()
  tier: LOCATION_TIER;

  @ValidateIf(
    (dto: RegisterOwnerLocationDto) => dto.tier === LOCATION_TIER.PAID,
  )
  @IsEnum(LOCATION_PRICING_OPTION)
  @IsNotEmpty()
  pricingOption?: LOCATION_PRICING_OPTION;

  @ValidateIf(
    (dto: RegisterOwnerLocationDto) =>
      dto.tier === LOCATION_TIER.PAID &&
      dto.pricingOption === LOCATION_PRICING_OPTION.HOURLY,
  )
  @IsInt() // whole kobo
  @Min(1)
  pricePerHour?: number; // kobo, total for the pitch per hour (pooled)

  @ValidateIf(
    (dto: RegisterOwnerLocationDto) =>
      dto.tier === LOCATION_TIER.PAID &&
      dto.pricingOption === LOCATION_PRICING_OPTION.MONTHLY,
  )
  @IsInt() // whole kobo
  @Min(1)
  paymentPerPersonMonthly?: number;

  @IsOptional()
  @IsString()
  pitchPhoto?: string;

  @IsNotEmpty()
  @ValidateNested()
  @Type(() => RegisterOwnerLocationCoordinatesDto)
  location: RegisterOwnerLocationCoordinatesDto;
}

export class RegisterOwnerPayoutDto {
  @IsString()
  @IsOptional()
  bankCode?: string;

  @IsString()
  @IsOptional()
  bankName?: string;

  @IsString()
  @IsOptional()
  accountNumber?: string;
}

export class RegisterOwnerRequest {
  @IsNotEmpty()
  @ValidateNested()
  @Type(() => RegisterOwnerUserDto)
  user: RegisterOwnerUserDto;

  @IsNotEmpty()
  @ValidateNested()
  @Type(() => RegisterOwnerLocationDto)
  location: RegisterOwnerLocationDto;

  @IsNotEmpty()
  @ValidateNested()
  @Type(() => RegisterOwnerPayoutDto)
  payout: RegisterOwnerPayoutDto;

  @Equals(true, { message: 'termsAccepted must be true' })
  termsAccepted: boolean;

  @IsBoolean()
  @IsOptional()
  newsletterOptIn?: boolean;
}

export class ForgotPasswordDto {
  @IsEmail()
  @IsNotEmpty()
  email: string;
}

export class VerifyOtpDto {
  @IsEmail()
  @IsNotEmpty()
  email: string;

  @IsNumber()
  @IsNotEmpty()
  otp: number;
}

export class SendEmailVerifyDto {
  @IsEmail()
  @IsNotEmpty()
  email: string;
}

export class VerifyEmailOtpDto {
  @IsEmail()
  @IsNotEmpty()
  email: string;

  @IsNumber()
  @IsNotEmpty()
  otp: number;
}

export class PromoteUserDto {
  @IsEnum([USER_ROLE.ADMIN, USER_ROLE.SUPER_ADMIN], {
    message: 'role must be admin or super_admin',
  })
  @IsNotEmpty()
  role: USER_ROLE.ADMIN | USER_ROLE.SUPER_ADMIN;
}

export class ChangePasswordDto {
  @IsString()
  @IsNotEmpty()
  oldPassword: string;

  @IsString()
  @IsNotEmpty()
  @MinLength(6, { message: 'Password must be at least 6 characters long' })
  newPassword: string;

  @IsString()
  @IsNotEmpty()
  confirmNewPassword: string;
}

export class ResetPasswordDto {
  @IsEmail({}, { message: 'Invalid email format' })
  @IsNotEmpty()
  email: string;

  @IsNotEmpty()
  @MinLength(6, { message: 'Password must be at least 6 characters long' })
  newPassword: string;

  @IsNotEmpty()
  confirmPassword: string;
}
