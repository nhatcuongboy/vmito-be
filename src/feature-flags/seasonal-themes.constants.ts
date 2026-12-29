/** Decorations the mobile app can wear, in the order admins see them. */
export enum SeasonalTheme {
  CHRISTMAS = 'CHRISTMAS',
  LUNAR_NEW_YEAR = 'LUNAR_NEW_YEAR',
}

/**
 * The feature flag behind each theme. Installed app versions read these keys
 * from GET /feature-flags, so they must never be renamed.
 */
export const SEASONAL_THEME_FLAG_KEYS: Record<SeasonalTheme, string> = {
  [SeasonalTheme.CHRISTMAS]: 'HOME_CHRISTMAS_EFFECT_ENABLED',
  [SeasonalTheme.LUNAR_NEW_YEAR]: 'HOME_LUNAR_NEW_YEAR_EFFECT_ENABLED',
};
