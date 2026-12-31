-- Lunar New Year (Tết) decoration on the app's Home screen: falling peach and
-- apricot petals, a blossom sprig on the wordmark and a seasonal greeting.
-- Seeded off: an admin turns it on from the app when the season starts, which
-- also turns the Christmas one off (see SeasonalThemesService).
INSERT INTO "feature_flags" ("id", "key", "enabled", "description", "createdAt", "updatedAt")
VALUES (
  'cfeatureflag0homelunarnewyr',
  'HOME_LUNAR_NEW_YEAR_EFFECT_ENABLED',
  false,
  'Lunar New Year decoration on the app Home screen (petals, blossom on the wordmark, greeting). Toggled by admins in the app.',
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
)
ON CONFLICT ("key") DO NOTHING;
