import { distanceKm, haversineKm } from './geo.utils';

describe('geo.utils', () => {
  // Hồ Hoàn Kiếm → Lăng Bác, ~2.5km apart.
  const hoanKiem = { lat: 21.0287, lng: 105.8524 };
  const langBac = { lat: 21.0368, lng: 105.8346 };

  it('returns 0 for the same point', () => {
    expect(haversineKm(10, 106, 10, 106)).toBe(0);
    expect(distanceKm(10, 106, 10, 106)).toBe(0);
  });

  it('is symmetric', () => {
    expect(
      haversineKm(hoanKiem.lat, hoanKiem.lng, langBac.lat, langBac.lng)
    ).toBeCloseTo(
      haversineKm(langBac.lat, langBac.lng, hoanKiem.lat, hoanKiem.lng),
      10
    );
  });

  it('rounds to one decimal place', () => {
    const raw = haversineKm(
      hoanKiem.lat,
      hoanKiem.lng,
      langBac.lat,
      langBac.lng
    );
    const rounded = distanceKm(
      hoanKiem.lat,
      hoanKiem.lng,
      langBac.lat,
      langBac.lng
    );
    expect(raw).toBeGreaterThan(1.5);
    expect(raw).toBeLessThan(3);
    expect(rounded).toBe(Math.round(raw * 10) / 10);
  });

  it('matches the known Hà Nội → TP.HCM distance (~1137km)', () => {
    expect(distanceKm(21.0285, 105.8542, 10.8231, 106.6297)).toBeCloseTo(
      1137,
      -1
    );
  });
});
