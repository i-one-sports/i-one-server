import { PITCH_CITY } from '@app/common';

// Words in a pitch address that place it in one of our cities — the city
// itself, its state, and well-known areas. Used to backfill Location.city
// from addresses; owners can correct it (PATCH /location/:id/city).
export const CITY_ALIASES: Record<PITCH_CITY, string[]> = {
  [PITCH_CITY.LAGOS]: [
    'lagos', 'lekki', 'ikeja', 'ikoyi', 'victoria island', 'ajah', 'yaba', 'surulere', 'sangotedo', 'lakowe',
    'ikorodu', 'festac', 'gbagada', 'maryland', 'magodo', 'ogba', 'oshodi', 'apapa', 'ikota', 'chevron',
    'awoyaya', 'okota', 'eti osa', 'eti-osa',
  ],
  [PITCH_CITY.ABUJA]: ['abuja', 'fct', 'wuse', 'garki', 'maitama', 'asokoro', 'gwarinpa', 'jabi', 'utako', 'kubwa', 'lugbe'],
  [PITCH_CITY.PORT_HARCOURT]: ['port harcourt', 'portharcourt', 'rivers state', 'gra phase', 'rumuokoro', 'trans amadi'],
  [PITCH_CITY.IBADAN]: ['ibadan', 'oyo state', 'bodija', 'ring road', 'dugbe', 'challenge'],
  [PITCH_CITY.BENIN_CITY]: ['benin city', 'edo state', 'ugbowo', 'sapele road'],
  [PITCH_CITY.KANO]: ['kano', 'nassarawa gra', 'sabon gari'],
};

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const PATTERNS = (Object.entries(CITY_ALIASES) as Array<[PITCH_CITY, string[]]>).map(
  ([city, aliases]) => [city, new RegExp(`\\b(${aliases.map(escape).join('|')})\\b`, 'i')] as const,
);

// The one city an address points to, or null when none or several match
// (left for the owner to set).
export function cityFromAddress(address: string | null | undefined): PITCH_CITY | null {
  if (!address) return null;
  const matches = PATTERNS.filter(([, pattern]) => pattern.test(address)).map(([city]) => city);
  return matches.length === 1 ? matches[0] : null;
}
