const {
  AndroidConfig,
  withAndroidManifest,
  withInfoPlist,
} = require('@expo/config-plugins');

/**
 * Determines whether the native prebuild targets a production release binary
 * (where Metro dev-server localhost exceptions and INTERNET permission must be stripped).
 */
function isProductionBuild(options) {
  if (options && typeof options.isProduction === 'boolean') {
    return options.isProduction;
  }
  return (
    process.env.APP_VARIANT === 'production' ||
    process.env.EAS_BUILD_PROFILE === 'production' ||
    process.env.DOCKETPAD_STRIP_INTERNET === '1'
  );
}

/**
 * Hardens iOS Info.plist:
 * - Disables NSAllowsArbitraryLoads (fixes Expo's permissive default).
 * - Removes localhost HTTP exception in production builds.
 * - Disables USB/Finder file sharing of app documents (UIFileSharingEnabled / LSSupportsOpeningDocumentsInPlace).
 */
function applyIosSecurityPlist(infoPlist, options) {
  const prod = isProductionBuild(options);

  const hardenedAts = {
    NSAllowsArbitraryLoads: false,
  };

  if (!prod) {
    hardenedAts.NSExceptionDomains = {
      localhost: {
        NSExceptionAllowsInsecureHTTPLoads: true,
      },
    };
  }

  infoPlist.NSAppTransportSecurity = hardenedAts;
  infoPlist.UIFileSharingEnabled = false;
  infoPlist.LSSupportsOpeningDocumentsInPlace = false;
  infoPlist.ITSAppUsesNonExemptEncryption = false;

  return infoPlist;
}

/**
 * Hardens AndroidManifest.xml:
 * - Forces android:allowBackup="false" and android:usesCleartextTraffic="false" on <application>,
 *   protected with tools:replace so third-party SDK manifests cannot override them during Gradle merge.
 * - Strips android.permission.INTERNET and android.permission.SYSTEM_ALERT_WINDOW via tools:node="remove"
 *   on production builds so release binaries have OS-enforced zero network capability.
 */
function applyAndroidSecurityManifest(androidManifest, options) {
  const prod = isProductionBuild(options);

  let updated = AndroidConfig.Manifest.ensureToolsAvailable(androidManifest);
  const mainApp = AndroidConfig.Manifest.getMainApplication(updated);

  if (mainApp && mainApp.$) {
    mainApp.$['android:allowBackup'] = 'false';
    mainApp.$['android:fullBackupContent'] = 'false';
    mainApp.$['android:usesCleartextTraffic'] = 'false';

    const existingReplace = String(mainApp.$['tools:replace'] || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const mergedReplace = Array.from(
      new Set([
        ...existingReplace,
        'android:allowBackup',
        'android:fullBackupContent',
        'android:usesCleartextTraffic',
      ])
    );
    mainApp.$['tools:replace'] = mergedReplace.join(',');
  }

  if (prod) {
    updated = AndroidConfig.Permissions.addBlockedPermissions(updated, [
      'android.permission.INTERNET',
      'android.permission.SYSTEM_ALERT_WINDOW',
    ]);
  }

  return updated;
}

function withHardenedSecurity(config, options) {
  let updatedConfig = withInfoPlist(config, (modConfig) => {
    modConfig.modResults = applyIosSecurityPlist(modConfig.modResults, options);
    return modConfig;
  });

  updatedConfig = withAndroidManifest(updatedConfig, (modConfig) => {
    modConfig.modResults = applyAndroidSecurityManifest(
      modConfig.modResults,
      options
    );
    return modConfig;
  });

  return updatedConfig;
}

module.exports = withHardenedSecurity;
module.exports.applyIosSecurityPlist = applyIosSecurityPlist;
module.exports.applyAndroidSecurityManifest = applyAndroidSecurityManifest;
module.exports.isProductionBuild = isProductionBuild;
