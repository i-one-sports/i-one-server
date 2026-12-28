import { REMOVED, sanitize } from './sanitize';

// A Paystack charge.success, trimmed.
const charge = {
  event: 'charge.success',
  data: {
    id: 302961,
    reference: 'WALLET_TOPUP_abc',
    amount: 1029562,
    fees: 25443,
    status: 'success',
    channel: 'card',
    ip_address: '41.58.1.2',
    metadata: { paymentType: 'WALLET_TOPUP', reference: 'WALLET_TOPUP_abc' },
    authorization: {
      authorization_code: 'AUTH_8dfhjjdt',
      bin: '408408',
      last4: '4081',
      exp_month: '12',
      exp_year: '2030',
      card_type: 'visa',
      bank: 'TEST BANK',
      brand: 'visa',
      reusable: true,
      signature: 'SIG_uSYN4fv1adlAuoij8QXh',
    },
    customer: { id: 84312, first_name: 'Ada', last_name: 'Obi', email: 'ada@example.com', phone: '08012345678', customer_code: 'CUS_x' },
  },
};

describe('sanitize', () => {
  const clean = sanitize(charge) as typeof charge;

  it('removes the reusable card token, signature, card prefix and expiry', () => {
    const text = JSON.stringify(clean);
    for (const secret of ['AUTH_8dfhjjdt', 'SIG_uSYN4fv1adlAuoij8QXh', '408408', '2030']) expect(text).not.toContain(secret);
    expect(clean.data.authorization.authorization_code).toBe(REMOVED);
  });

  it("removes the customer's contact details and IP", () => {
    const text = JSON.stringify(clean);
    for (const personal of ['ada@example.com', '08012345678', 'Ada', 'Obi', '41.58.1.2']) expect(text).not.toContain(personal);
  });

  it('keeps everything needed to debug the payment', () => {
    expect(clean.data).toMatchObject({ reference: 'WALLET_TOPUP_abc', amount: 1029562, fees: 25443, status: 'success', channel: 'card' });
    expect(clean.data.authorization).toMatchObject({ last4: '4081', brand: 'visa', card_type: 'visa', bank: 'TEST BANK', reusable: true });
    expect(clean.data.customer).toMatchObject({ id: 84312, customer_code: 'CUS_x' });
    expect(clean.data.metadata).toEqual(charge.data.metadata);
  });

  it('does not change the input', () => {
    expect(charge.data.authorization.authorization_code).toBe('AUTH_8dfhjjdt');
  });

  it('cleans inside arrays and wraps non-objects', () => {
    expect(sanitize([{ email: 'x@y.z' }])).toEqual({ value: [{ email: REMOVED }] });
    expect(sanitize('plain')).toEqual({ value: 'plain' });
  });
});

describe('sanitize: payout account numbers', () => {
  // A Paystack transfer.success, trimmed.
  const transfer = {
    event: 'transfer.success',
    data: {
      reference: 'WITHDRAWAL_abc',
      amount: 200000,
      status: 'success',
      recipient: {
        recipient_code: 'RCP_x',
        details: { account_number: '0405543411', account_name: 'MARVELLOUS EZEMBA', bank_name: 'Guaranty Trust Bank' },
      },
    },
  };

  it('keeps only the last 4 digits of an account number', () => {
    const clean = sanitize(transfer) as typeof transfer;
    expect(clean.data.recipient.details.account_number).toBe('******3411');
    expect(JSON.stringify(clean)).not.toContain('0405543411');
    expect(clean.data.recipient.details.bank_name).toBe('Guaranty Trust Bank');
    expect(clean.data.recipient.recipient_code).toBe('RCP_x');
  });

  it('masks a camelCase accountNumber too, and leaves a masked one as it is', () => {
    expect(sanitize({ accountNumber: '0123456789' })).toEqual({ accountNumber: '******6789' });
    expect(sanitize({ account_number: '******6789' })).toEqual({ account_number: '******6789' });
  });
});
