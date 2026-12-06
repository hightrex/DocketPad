/**
 * High-contrast, sunlight-readable field ergonomics theme tokens for DocketPad.
 * Pure black/white base with high-vis amber (#F59E0B) primary accents.
 */

export const FIELD_COLORS = {
  bg: '#000000',
  surface: '#121214',
  surfaceElevated: '#1C1C20',
  text: '#FFFFFF',
  textSecondary: '#D4D4D8',
  amber: '#F59E0B',
  amberPressed: '#D97706',
  blackText: '#000000',
  border: '#52525B',
  borderHighContrast: '#FFFFFF',
  dangerRed: '#EF4444',
  successGreen: '#10B981',
} as const;

export const ERGONOMICS = {
  MIN_TAP_HEIGHT: 56,
  PRIMARY_CTA_HEIGHT: 64,
  RADAR_CTA_HEIGHT: 68,
  BORDER_WIDTH: 2,
  RADIUS: 10,
  SPACING_XS: 6,
  SPACING_SM: 10,
  SPACING_MD: 16,
  SPACING_LG: 20,
} as const;
