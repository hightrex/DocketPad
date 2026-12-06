import type { AndroidManifest, ConfigPlugin, InfoPlist } from '@expo/config-plugins';

export interface HardenedSecurityPluginOptions {
  readonly isProduction?: boolean;
}

export function isProductionBuild(options?: HardenedSecurityPluginOptions): boolean;

export function applyIosSecurityPlist(
  infoPlist: InfoPlist,
  options?: HardenedSecurityPluginOptions
): InfoPlist;

export function applyAndroidSecurityManifest(
  androidManifest: AndroidManifest,
  options?: HardenedSecurityPluginOptions
): AndroidManifest;

declare const withHardenedSecurity: ConfigPlugin<HardenedSecurityPluginOptions | void>;
export default withHardenedSecurity;
