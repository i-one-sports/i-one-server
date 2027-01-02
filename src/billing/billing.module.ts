import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Wallet, WalletSchema } from '@app/common/schemas/wallet.schema';
import { Transaction, TransactionSchema } from '@app/common/schemas/transaction.schema';
import { LedgerEntry, LedgerEntrySchema } from '@app/common/schemas/ledger-entry.schema';
import { WebhookEvent, WebhookEventSchema } from '@app/common/schemas/webhook-event.schema';
import { SessionPayment, SessionPaymentSchema } from '@app/common/schemas/session-payment.schema';
import { BankAccount, BankAccountSchema } from '@app/common/schemas/bank-account.schema';
import { Session, SessionSchema } from '@app/common/schemas/session.schema';
import { Set, SetSchema } from '@app/common/schemas/sets.schema';
import { Location, LocationSchema } from '@app/common/schemas/location.schema';
import { PlatformCommission, PlatformCommissionSchema } from '@app/common/schemas/platform-commission.schema';
import { PaymentIdempotencyKey, PaymentIdempotencyKeySchema } from '@app/common/schemas/payment-idempotency-key.schema';
import { MonthlyPass, MonthlyPassSchema } from '@app/common/schemas/monthly-pass.schema';
import { MonthlyPassRepository } from './repositories/monthly-pass.repository';
import { MonthlyPassService } from './services/monthly-pass.service';
import { MonthlyPassController } from './controllers/monthly-pass.controller';
import { LocationRepository } from '../locations/locations.repository';
import { SessionRepository } from '../sessions/sessions.repository';

import { WalletRepository } from './repositories/wallet.repository';
import { TransactionRepository } from './repositories/transaction.repository';
import { LedgerRepository } from './repositories/ledger.repository';
import { WebhookEventRepository } from './repositories/webhook-event.repository';
import { SessionPaymentRepository } from './repositories/session-payment.repository';
import { BankAccountRepository } from './repositories/bank-account.repository';
import { PlatformCommissionRepository } from './repositories/platform-commission.repository';
import { PaymentIdempotencyKeyRepository } from './repositories/payment-idempotency-key.repository';

import { WalletService } from './services/wallet.service';
import { SessionPaymentService } from './services/session-payment.service';
import { SessionPaymentEventService } from './services/session-payment-event.service';
import { WebhookService } from './services/webhook.service';
import { WithdrawalService } from './services/withdrawal.service';
import { LocationBillingService } from './services/location-billing.service';
import { PlatformPostingService } from './services/platform-posting.service';

import { WalletController } from './controllers/wallet.controller';
import { WebhookController } from './controllers/webhook.controller';
import { AdminBillingController } from './controllers/admin-billing.controller';
import { LocationBillingController } from './controllers/location-billing.controller';

import { PaystackService } from '@app/common/providers/paystack.service';
import { PaystackProvider } from './payments/providers/paystack.provider';
import { PaymentProviders } from './payments/providers/payment-providers';
import { ProviderPaymentStrategy } from './payments/strategies/provider-payment.strategy';
import { WalletPaymentStrategy } from './payments/strategies/wallet-payment.strategy';
import { MonthlyPassHandler } from './payments/handlers/monthly-pass.handler';
import { PaymentJobsService } from './payments/payment-jobs.service';
import { WalletPostingService } from './services/wallet-posting.service';
import { WalletTopUpHandler } from './payments/handlers/wallet-topup.handler';
import { PaymentOrchestrator } from './payments/payment.orchestrator';
import { BILL_HANDLERS, BILL_PAYMENT_STRATEGIES, BillHandler, BillPaymentStrategy } from './payments/payment.types';
import { SettingsModule } from '../settings/settings.module';
import { SetsModule } from '../sets/sets.module';

@Module({
  imports: [
    SettingsModule,
    SetsModule,
    MongooseModule.forFeature([
      { name: Wallet.name, schema: WalletSchema },
      { name: Transaction.name, schema: TransactionSchema },
      { name: LedgerEntry.name, schema: LedgerEntrySchema },
      { name: WebhookEvent.name, schema: WebhookEventSchema },
      { name: SessionPayment.name, schema: SessionPaymentSchema },
      { name: PaymentIdempotencyKey.name, schema: PaymentIdempotencyKeySchema },
      { name: BankAccount.name, schema: BankAccountSchema },
      { name: Session.name, schema: SessionSchema },
      { name: Set.name, schema: SetSchema },
      { name: PlatformCommission.name, schema: PlatformCommissionSchema },
      { name: Location.name, schema: LocationSchema },
      { name: MonthlyPass.name, schema: MonthlyPassSchema },
    ]),
  ],
  controllers: [
    WalletController,
    WebhookController,
    AdminBillingController,
    LocationBillingController,
    MonthlyPassController,
  ],
  providers: [
    WalletRepository,
    TransactionRepository,
    LedgerRepository,
    WebhookEventRepository,
    SessionPaymentRepository,
    PaymentIdempotencyKeyRepository,
    BankAccountRepository,
    PlatformCommissionRepository,
    WalletService,
    SessionPaymentService,
    SessionPaymentEventService,
    WebhookService,
    WithdrawalService,
    LocationBillingService,
    PlatformPostingService,
    MonthlyPassRepository,
    MonthlyPassService,
    LocationRepository,
    SessionRepository,
    PaystackService,
    // ─── Payments: provider interface, strategies, handlers, orchestrator ───
    PaystackProvider,
    PaymentProviders,
    WalletPostingService,
    ProviderPaymentStrategy,
    WalletPaymentStrategy,
    WalletTopUpHandler,
    MonthlyPassHandler, // registers itself with the orchestrator (it needs the orchestrator)
    PaymentJobsService,
    // The orchestrator's two lookup tables: add a bill payment strategy / bill
    // handler here (handlers in other modules call orchestrator.registerHandler).
    {
      provide: BILL_PAYMENT_STRATEGIES,
      useFactory: (...strategies: BillPaymentStrategy[]) => strategies,
      inject: [ProviderPaymentStrategy, WalletPaymentStrategy],
    },
    {
      provide: BILL_HANDLERS,
      useFactory: (...handlers: BillHandler[]) => handlers,
      inject: [WalletTopUpHandler],
    },
    PaymentOrchestrator,
  ],
  exports: [
    PaymentOrchestrator,
    WalletService,
    WalletPostingService,
    PlatformPostingService,
    TransactionRepository,
    SessionPaymentService,
    SessionPaymentEventService,
    WithdrawalService,
    MonthlyPassService,
  ],
})
export class BillingModule {}
