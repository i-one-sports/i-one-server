import { isMaskedAccountNumber, maskAccountNumber } from './account-number';

describe('maskAccountNumber', () => {
  it('keeps the last 4 digits', () => {
    expect(maskAccountNumber('0405543411')).toBe('******3411');
    expect(maskAccountNumber(' 0405543411 ')).toBe('******3411');
  });

  it('leaves an already-masked number unchanged', () => {
    expect(maskAccountNumber('******3411')).toBe('******3411');
    expect(isMaskedAccountNumber('******3411')).toBe(true);
    expect(isMaskedAccountNumber('0405543411')).toBe(false);
  });
});
