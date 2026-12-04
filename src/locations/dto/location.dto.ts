import {
  LOCATION_PRICING_OPTION,
  LOCATION_TIER,
  LocationCoordinates,
  PITCH_CITY,
  PITCH_CONDITION,
} from '@app/common';
import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsNotEmpty,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class LocationCoordinatesDto {
  @IsIn(['Point'])
  @IsOptional()
  type?: 'Point';

  @IsArray()
  @IsNumber({}, { each: true })
  coordinates: [number, number];
}

export class CreateLocationDto {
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

  @IsNotEmpty()
  @IsString()
  name: string;

  @IsNotEmpty()
  @IsString()
  address: string;

  @IsEnum(LOCATION_TIER)
  @IsNotEmpty()
  tier: LOCATION_TIER;

  @ValidateIf((dto: CreateLocationDto) => dto.tier === LOCATION_TIER.PAID)
  @IsEnum(LOCATION_PRICING_OPTION)
  @IsNotEmpty()
  pricingOption?: LOCATION_PRICING_OPTION;

  // Kobo. Total price of the pitch per hour — members split it between
  // themselves (pooled payment).
  @ValidateIf(
    (dto: CreateLocationDto) =>
      dto.tier === LOCATION_TIER.PAID &&
      dto.pricingOption === LOCATION_PRICING_OPTION.HOURLY,
  )
  @IsInt() // whole kobo
  @Min(1)
  pricePerHour?: number;

  @ValidateIf(
    (dto: CreateLocationDto) =>
      dto.tier === LOCATION_TIER.PAID &&
      dto.pricingOption === LOCATION_PRICING_OPTION.MONTHLY,
  )
  @IsInt() // whole kobo
  @Min(1)
  paymentPerPersonMonthly?: number;

  @IsString()
  pitchPhoto?: string;

  @IsString()
  @IsOptional()
  pitchMax?: string;

  @IsString()
  @IsOptional()
  pitchSize?: string;

  @IsNotEmpty()
  @ValidateNested()
  @Type(() => LocationCoordinatesDto)
  location: LocationCoordinatesDto;

  @IsBoolean()
  @IsOptional()
  friendly?: boolean;

  @IsBoolean()
  @IsOptional()
  tournament?: boolean;

  // Optional so app builds that don't send it keep working; a pitch needs a
  // city before it can take tournament bookings.
  @IsOptional()
  @IsEnum(PITCH_CITY, { message: `city must be one of: ${Object.values(PITCH_CITY).join(', ')}` })
  city?: PITCH_CITY;
}

export class UpdatePitchCityDto {
  @IsEnum(PITCH_CITY, { message: `city must be one of: ${Object.values(PITCH_CITY).join(', ')}` })
  city: PITCH_CITY;
}

export class UpdatePitchConditionDto {
  @IsEnum(PITCH_CONDITION, {
    message: `pitchCondition must be one of: ${Object.values(PITCH_CONDITION).join(', ')}`,
  })
  @IsNotEmpty()
  pitchCondition: PITCH_CONDITION;
}

export class UpdateLocationPricingDto {
  @IsEnum(LOCATION_TIER)
  @IsNotEmpty()
  tier: LOCATION_TIER;

  @ValidateIf((dto: UpdateLocationPricingDto) => dto.tier === LOCATION_TIER.PAID)
  @IsEnum(LOCATION_PRICING_OPTION)
  @IsNotEmpty()
  pricingOption?: LOCATION_PRICING_OPTION;

  // Kobo. Total price of the pitch per hour (pooled payment).
  @ValidateIf(
    (dto: UpdateLocationPricingDto) =>
      dto.tier === LOCATION_TIER.PAID &&
      dto.pricingOption === LOCATION_PRICING_OPTION.HOURLY,
  )
  @IsInt() // whole kobo
  @Min(1)
  pricePerHour?: number;

  @ValidateIf(
    (dto: UpdateLocationPricingDto) =>
      dto.tier === LOCATION_TIER.PAID &&
      dto.pricingOption === LOCATION_PRICING_OPTION.MONTHLY,
  )
  @IsInt() // whole kobo
  @Min(1)
  paymentPerPersonMonthly?: number;
}

export class UpdateMonthlyPassSalesDto {
  @IsBoolean()
  paused: boolean;
}

// The owner's tournament hire price for this pitch (kobo per hour), or null
// to clear it. Display only: organisers see it and pay the owner directly.
// Not needed for the pitch to be picked — like sessions, any listed pitch can be.
export class UpdateTournamentPricingDto {
  @ValidateIf((dto: UpdateTournamentPricingDto) => dto.tournamentHirePerHour !== null)
  @IsInt()
  @Min(100, { message: 'tournamentHirePerHour is in kobo and must be at least 100 (₦1)' })
  tournamentHirePerHour: number | null;
}

export class UpdateOpeningHoursDto {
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
}

export class ViewNearbyLocationsDto {
  longitude: string;
  latitude: string;
  maxDistance?: number;
}
