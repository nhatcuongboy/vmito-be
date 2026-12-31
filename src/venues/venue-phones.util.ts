/** Stored shape of one entry in `Venue.additionalPhones`. */
export type VenuePhone = { number: string; label?: string };

/** `+84…` and `0…` spellings of the same number compare equal. */
function phoneKey(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  const isInternational =
    phone.trim().startsWith('+84') ||
    (digits.length === 11 && digits.startsWith('84'));
  return isInternational ? `0${digits.slice(2)}` : digits;
}

/**
 * Cleans a list of extra numbers (DTO input or stored JSON): strips spaces,
 * drops blank labels, malformed entries, duplicates and the primary number.
 */
export function normalizeAdditionalPhones(
  value: unknown,
  primaryPhone?: string | null
): VenuePhone[] {
  if (!Array.isArray(value)) return [];

  const seen = new Set<string>();
  if (primaryPhone) seen.add(phoneKey(primaryPhone));

  const phones: VenuePhone[] = [];
  for (const entry of value as Partial<Record<keyof VenuePhone, unknown>>[]) {
    if (typeof entry?.number !== 'string') continue;
    const number = entry.number.replace(/\s+/g, '');
    const key = phoneKey(number);
    if (!key || seen.has(key)) continue;
    seen.add(key);

    const label = typeof entry.label === 'string' ? entry.label.trim() : '';
    phones.push(label ? { number, label } : { number });
  }
  return phones;
}
