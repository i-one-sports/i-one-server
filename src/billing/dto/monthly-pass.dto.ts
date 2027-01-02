import { IsEnum, IsMongoId, IsOptional } from 'class-validator';
import { PaymentMethod } from '@app/common';

export class MonthlyPassCheckoutDto {
  // WALLET (paid at once) or PROVIDER (card checkout). Default PROVIDER.
  @IsOptional()
  @IsEnum(PaymentMethod)
  method?: PaymentMethod;

  // Buy-to-join: the session at this pitch to hold a spot in while paying.
  @IsOptional()
  @IsMongoId()
  holdSessionId?: string;
}
