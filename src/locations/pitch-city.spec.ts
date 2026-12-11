import { PITCH_CITY } from '@app/common';
import { cityFromAddress } from './pitch-city';

describe('cityFromAddress', () => {
  it.each([
    ['Admiralty Way, Lekki Phase 1, Lagos', PITCH_CITY.LAGOS],
    ['12 Lakowe Rd, Ibeju-Lekki', PITCH_CITY.LAGOS],
    ['Plot 5, Wuse 2, FCT', PITCH_CITY.ABUJA],
    ['Garki Area 11', PITCH_CITY.ABUJA],
    ['Trans Amadi Layout', PITCH_CITY.PORT_HARCOURT],
    ['Bodija, Ibadan', PITCH_CITY.IBADAN],
    ['Ugbowo, Benin City, Edo State', PITCH_CITY.BENIN_CITY],
    ['Sabon Gari, Kano', PITCH_CITY.KANO],
    ['No 11, Trinity Estate, Awoyaya', PITCH_CITY.LAGOS],
    ['7 Chris Okafor street okota', PITCH_CITY.LAGOS],
    ['Arcadia groove estate eti osa', PITCH_CITY.LAGOS],
    ['Eti-Osa LGA', PITCH_CITY.LAGOS],
  ])('%s → %s', (address, city) => {
    expect(cityFromAddress(address)).toBe(city);
  });

  it('null when nothing matches, when two cities match, or no address', () => {
    expect(cityFromAddress('5 Pitch Road')).toBeNull();
    expect(cityFromAddress('Lagos–Ibadan Expressway')).toBeNull();
    expect(cityFromAddress('')).toBeNull();
    expect(cityFromAddress(undefined)).toBeNull();
  });

  it('matches whole words only', () => {
    expect(cityFromAddress('Kanopy Street')).toBeNull();
  });
});
