import { IsEnum, IsMongoId, IsOptional, IsString, IsUrl, Matches, MaxLength, MinLength } from 'class-validator';
import { PITCH_CITY } from '@app/common';

const CITY_MESSAGE = `city must be one of: ${Object.values(PITCH_CITY).join(', ')}`;

export class CreateClubDto {
  @IsString()
  @MinLength(2)
  @MaxLength(40)
  name: string;

  @IsEnum(PITCH_CITY, { message: CITY_MESSAGE })
  city: PITCH_CITY;

  @IsOptional()
  @IsUrl()
  logo?: string;

  @IsOptional()
  @Matches(/^#[0-9A-Fa-f]{6}$/, { message: 'colour must be a hex colour like #1E88E5' })
  colour?: string;

  @IsOptional()
  @IsString()
  @MaxLength(280)
  description?: string;
}

export class UpdateClubDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(40)
  name?: string;

  @IsOptional()
  @IsEnum(PITCH_CITY, { message: CITY_MESSAGE })
  city?: PITCH_CITY;

  @IsOptional()
  @IsUrl()
  logo?: string;

  @IsOptional()
  @Matches(/^#[0-9A-Fa-f]{6}$/, { message: 'colour must be a hex colour like #1E88E5' })
  colour?: string;

  @IsOptional()
  @IsString()
  @MaxLength(280)
  description?: string;
}

export class JoinClubDto {
  @IsString()
  @Matches(/^[A-Za-z0-9]{4,12}$/, { message: 'Enter the team code you were given' })
  code: string;
}

export class HandOverDto {
  @IsMongoId()
  userId: string;
}
