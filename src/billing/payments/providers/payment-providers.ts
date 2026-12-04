import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PaymentProvider } from './payment-provider.interface';
import { PaystackProvider } from './paystack.provider';

// Every provider, by its own name. New payments use the one PAYMENT_PROVIDER
// names (default 'paystack'), like MAIL_PROVIDER picks the mail provider.
// Anything about an existing payment (confirm, verify, refund) uses
// get(tx.provider) — the provider that took the money, even after switching.
//
// Adding a provider: implement PaymentProvider and add it to the constructor.
@Injectable()
export class PaymentProviders {
  private readonly logger = new Logger(PaymentProviders.name);
  private readonly byName = new Map<string, PaymentProvider>();
  private readonly activeName: string;

  constructor(config: ConfigService, paystack: PaystackProvider) {
    for (const provider of [paystack]) {
      if (this.byName.has(provider.name)) throw new Error(`Two payment providers are named "${provider.name}"`);
      this.byName.set(provider.name, provider);
    }
    this.activeName = (config.get<string>('PAYMENT_PROVIDER') || 'paystack').toLowerCase();
    // Fail at startup, not at a customer's checkout.
    if (!this.byName.has(this.activeName)) {
      throw new Error(`PAYMENT_PROVIDER "${this.activeName}" is not one of: ${[...this.byName.keys()].join(', ')}`);
    }
    this.logger.log(`Payment provider: ${this.activeName}`);
  }

  // For new payments.
  active(): PaymentProvider {
    return this.byName.get(this.activeName)!;
  }

  // For existing payments and webhooks; undefined if unknown.
  find(name: string | undefined): PaymentProvider | undefined {
    return name ? this.byName.get(name.toLowerCase()) : undefined;
  }

  get(name: string): PaymentProvider {
    const provider = this.find(name);
    if (!provider) throw new Error(`Unknown payment provider "${name}"`);
    return provider;
  }
}
