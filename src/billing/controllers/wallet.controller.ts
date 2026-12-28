import { Controller, Get, Post, Delete, Param, Query, Body, UseGuards, Patch, Sse, Header, Headers, HttpStatus } from '@nestjs/common';
import { from, merge, Observable } from 'rxjs';
import { filter, map } from 'rxjs/operators';
import { JwtAuthGuard } from 'src/auth/guards/jwt.guard';
import { IsOwnerGuard } from '@app/common/guards/is-owner.guard';
import { RolesGuard } from '@app/common/guards/roles.guard';
import { Roles } from '@app/common/decorators/roles.decorator';
import { CustomHttpException, USER_ROLE } from '@app/common';
import { CurrentUser } from '@app/common/decorators/currentUser.decorator';
import { User } from '@app/common/schemas/user.schema';
import { WalletService } from '../services/wallet.service';
import { SessionPaymentService } from '../services/session-payment.service';
import { IDEMPOTENCY_KEY_PATTERN, WithdrawalService } from '../services/withdrawal.service';
import { AddBankAccountDto, WithdrawFundsDto } from '../dto/withdrawal.dto';
import { SessionCheckoutDto } from '../dto/session-payment.dto';
import { FundMyWalletDto, TopUpQuoteQueryDto } from '../dto/wallet.dto';
import { SessionPaymentEventService } from '../services/session-payment-event.service';
import { CanViewPoolGuard } from '../guards/can-view-pool.guard';
import { CanViewSessionPaymentsGuard } from '../guards/can-view-session-payments.guard';
import { PaymentOrchestrator } from '../payments/payment.orchestrator';
import { WalletTopUpHandler } from '../payments/handlers/wallet-topup.handler';
import { PaymentMethod, PaymentType } from '@app/common';
import { Types } from 'mongoose';

@Controller('wallet')
@UseGuards(JwtAuthGuard)
export class WalletController {
  constructor(
    private readonly walletService: WalletService,
    private readonly sessionPaymentService: SessionPaymentService,
    private readonly withdrawalService: WithdrawalService,
    private readonly sessionPaymentEventService: SessionPaymentEventService,
    private readonly orchestrator: PaymentOrchestrator,
    private readonly topUps: WalletTopUpHandler,
  ) {}

  // Every signed-in user has a wallet (players: top up and spend in the app;
  // owners: also withdraw). Created on first use.
  @Get('me')
  async getMyWallet(@CurrentUser() user: User) {
    return this.walletService.getOrCreateWallet(user._id);
  }

  @Get('balance')
  async getBalance(@CurrentUser() user: User) {
    const wallet = await this.walletService.getOrCreateWallet(user._id);
    return {
      balance: wallet.balance, // spendable
      heldBalance: wallet.heldBalance ?? 0, // tournament entry fees not released yet
      withdrawable: this.withdrawalService.withdrawable(wallet, user.isOwner === true),
      currency: wallet.currency,
      kind: wallet.kind,
    };
  }

  @Get('transactions')
  async getTransactions(
    @CurrentUser() user: User,
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 50,
  ) {
    const wallet = await this.walletService.getOrCreateWallet(user._id);
    return await this.walletService.getTransactionHistory(wallet._id.toString(), page, limit);
  }

  @Get('user/:userId')
  @UseGuards(RolesGuard)
  @Roles(USER_ROLE.SUPER_ADMIN)
  async getWalletByUserId(@Param('userId') userId: string) {
    return this.walletService.getWalletByUserId(userId);
  }

  // What a top-up costs before paying: the processing fee is on top, so the
  // wallet gets exactly `amount`. e.g. amount 1000000 → total 1029562.
  @Get('fund/quote')
  async topUpQuote(@CurrentUser() user: User, @Query() dto: TopUpQuoteQueryDto) {
    return { ...(await this.topUps.quoteView(user._id, dto.amount)), provider: this.orchestrator.providerName() };
  }

  // Top up through Paystack (through the PaymentOrchestrator). Returns the checkout;
  // the wallet is credited when the provider confirms the payment.
  @Post('fund')
  async fundWallet(
    @CurrentUser() user: User,
    @Body() dto: FundMyWalletDto,
  ) {
    const outcome = await this.orchestrator.pay({
      type: PaymentType.WALLET_TOPUP,
      method: PaymentMethod.PROVIDER,
      payer: { userId: user._id as Types.ObjectId, email: user.email },
      amount: dto.amount,
    });
    // authorizationUrl + amount: the fields app builds before this release
    // read (amount = what the wallet receives; quote.total = what's charged).
    return {
      ...outcome,
      ...(outcome.status === 'PENDING' && { authorizationUrl: outcome.checkoutUrl }),
      amount: outcome.quote.amount,
    };
  }

  @Get('ledger')
  @UseGuards(IsOwnerGuard)
  async getLedger(
    @CurrentUser() user: User,
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 50,
  ) {
    const wallet = await this.walletService.getWalletByUserId(user._id.toString());
    return this.walletService.getLedger(wallet._id.toString(), page, limit);
  }

  @Get('session/:sessionId/payment-status')
  @UseGuards(CanViewSessionPaymentsGuard)
  async getSessionPaymentStatus(@Param('sessionId') sessionId: string) {
    return await this.sessionPaymentService.getSessionPaymentStatus(sessionId);
  }

  @Get('session/:sessionId/my-payment')
  async getMySessionPayment(
    @Param('sessionId') sessionId: string,
    @CurrentUser() user: User,
  ) {
    return await this.sessionPaymentService.getUserSessionPayment(
      sessionId,
      user._id.toString(),
    );
  }

  @Post('session/:sessionId/pay')
  async initializeSessionPayment(
    @Param('sessionId') sessionId: string,
    @CurrentUser() user: User,
    @Body() dto: SessionCheckoutDto,
  ) {
    return await this.sessionPaymentService.initializeCheckout(
      sessionId,
      user._id.toString(),
      user.email,
      dto?.amount,
    );
  }

  // Cancel the caller's open checkout on this session (e.g. to pay a
  // different amount). Confirms it instead if Paystack shows it was paid.
  @Delete('session/:sessionId/checkout')
  async cancelSessionCheckout(@Param('sessionId') sessionId: string, @CurrentUser() user: User) {
    return this.sessionPaymentService.cancelCheckout(sessionId, user._id.toString());
  }

  // Live paid / remaining for a POOL session. Sends the full snapshot on
  // connect (so a reconnect always re-syncs from the DB), then a fresh
  // snapshot whenever the pot changes, plus a 30s heartbeat.
  @Sse('session/:sessionId/payment-stream')
  @UseGuards(CanViewPoolGuard)
  @Header('Cache-Control', 'no-cache')
  @Header('X-Accel-Buffering', 'no')
  sessionPaymentStream(@Param('sessionId') sessionId: string): Observable<any> {
    const initial$ = from(this.sessionPaymentService.getPoolSnapshot(sessionId)).pipe(
      map((snapshot) => ({ type: 'pool_snapshot', snapshot, timestamp: Date.now() })),
    );

    const updates$ = this.sessionPaymentEventService
      .getPoolUpdates()
      .pipe(filter((event) => event.snapshot?.sessionId === sessionId));

    // Nest unsubscribes when the client disconnects.
    return merge(initial$, updates$, this.sessionPaymentEventService.getHeartbeat()).pipe(
      map((data) => ({ data })),
    );
  }

  // Bank accounts and withdrawals: pitch owners, and tournament organisers
  // with entry fees (they withdraw released earnings only).
  @Post('bank-accounts')
  async addBankAccount(
    @CurrentUser() user: User,
    @Body() dto: AddBankAccountDto,
  ) {
    await this.withdrawalService.assertCanWithdraw(user);
    return await this.withdrawalService.addBankAccount(
      user._id.toString(),
      dto.accountNumber,
      dto.bankCode,
      dto.bankName,
    );
  }

  @Get('bank-accounts')
  async getBankAccounts(@CurrentUser() user: User) {
    await this.withdrawalService.assertCanWithdraw(user);
    return await this.withdrawalService.getBankAccounts(user._id.toString());
  }

  @Patch('bank-accounts/:bankAccountId/default')
  async setDefaultBankAccount(
    @CurrentUser() user: User,
    @Param('bankAccountId') bankAccountId: string,
  ) {
    await this.withdrawalService.assertCanWithdraw(user);
    return await this.withdrawalService.setDefaultBankAccount(
      user._id.toString(),
      bankAccountId,
    );
  }

  @Delete('bank-accounts/:bankAccountId')
  async deleteBankAccount(
    @CurrentUser() user: User,
    @Param('bankAccountId') bankAccountId: string,
  ) {
    await this.withdrawalService.assertCanWithdraw(user);
    return await this.withdrawalService.deleteBankAccount(
      user._id.toString(),
      bankAccountId,
    );
  }

  // Optional Idempotency-Key header: the same key again returns the first
  // withdrawal instead of making another (retries, double taps).
  @Post('withdraw')
  async withdrawFunds(
    @CurrentUser() user: User,
    @Body() dto: WithdrawFundsDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    if (idempotencyKey !== undefined && !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
      throw new CustomHttpException('Idempotency-Key must be 8–100 letters, digits, - or _', HttpStatus.BAD_REQUEST, { code: 'INVALID_IDEMPOTENCY_KEY' });
    }
    await this.withdrawalService.assertCanWithdraw(user);
    return await this.withdrawalService.withdrawFunds(
      user._id.toString(),
      dto.amount,
      dto.bankAccountId,
      dto.reason,
      user.isOwner === true,
      idempotencyKey,
    );
  }
}
