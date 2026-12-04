import { IsDate, IsEnum, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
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
