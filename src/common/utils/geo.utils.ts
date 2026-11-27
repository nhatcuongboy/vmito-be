const EARTH_RADIUS_KM = 6371;

const toRad = (degrees: number) => degrees * (Math.PI / 180);

/** Great-circle distance between two coordinates, in kilometres (unrounded). */
export function haversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Distance in kilometres rounded to one decimal place — the value every
 * public `distance` field in API responses carries.
 */
export function distanceKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  return Math.round(haversineKm(lat1, lng1, lat2, lng2) * 10) / 10;
}
