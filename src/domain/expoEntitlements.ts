/**
 * Native Expo SecureStore + StoreKit / Google Play Billing stub adapter for One-Time Pro Unlock.
 * Ready to swap `localStubBillingAdapter` with `react-native-iap` or `expo-iap` when store IDs are provisioned.
 */

import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';

import {
  createEntitlementService,
  DOCKETPAD_PRO_PRODUCT_ID,
  type BillingPurchaseResult,
  type BillingStoreAdapter,
  type EntitlementService,
  type EntitlementStorageAdapter,
  type EntitlementTier,
  type StoredEntitlementRecord,
} from './entitlements';

declare const __DEV__: boolean | undefined;

const ENTITLEMENT_STORAGE_KEY = 'docketpad.entitlement.pro.v1';
const DEV_OVERRIDE_STORAGE_KEY = 'docketpad.entitlement.dev_override.v1';

const SECURE_STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

function isDevRuntime(): boolean {
  const globalDev = (globalThis as { __DEV__?: boolean }).__DEV__;
  if (typeof globalDev === 'boolean') {
    return globalDev;
  }
  return typeof __DEV__ !== 'undefined' && __DEV__ === true;
}

const expoEntitlementStorage: EntitlementStorageAdapter = {
  async readStoredEntitlement(): Promise<StoredEntitlementRecord | null> {
    const raw = await SecureStore.getItemAsync(
      ENTITLEMENT_STORAGE_KEY,
      SECURE_STORE_OPTIONS
    );
    if (!raw) {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<StoredEntitlementRecord>;
      if (parsed.tier !== 'free' && parsed.tier !== 'pro') {
        return null;
      }
      return {
        tier: parsed.tier,
        productId:
          typeof parsed.productId === 'string'
            ? parsed.productId
            : DOCKETPAD_PRO_PRODUCT_ID,
        purchasedAtIso:
          typeof parsed.purchasedAtIso === 'string'
            ? parsed.purchasedAtIso
            : null,
        transactionId:
          typeof parsed.transactionId === 'string'
            ? parsed.transactionId
            : null,
      };
    } catch {
      return null;
    }
  },

  async writeStoredEntitlement(
    record: StoredEntitlementRecord
  ): Promise<void> {
    await SecureStore.setItemAsync(
      ENTITLEMENT_STORAGE_KEY,
      JSON.stringify(record),
      SECURE_STORE_OPTIONS
    );
  },

  async readDevOverride(): Promise<EntitlementTier | null> {
    const raw = await SecureStore.getItemAsync(
      DEV_OVERRIDE_STORAGE_KEY,
      SECURE_STORE_OPTIONS
    );
    if (raw === 'free' || raw === 'pro') {
      return raw;
    }
    return null;
  },

  async writeDevOverride(tier: EntitlementTier | null): Promise<void> {
    if (tier === null) {
      await SecureStore.deleteItemAsync(
        DEV_OVERRIDE_STORAGE_KEY,
        SECURE_STORE_OPTIONS
      );
      return;
    }
    await SecureStore.setItemAsync(
      DEV_OVERRIDE_STORAGE_KEY,
      tier,
      SECURE_STORE_OPTIONS
    );
  },
};

/**
 * Local StoreKit / Google Play Billing stub interface (`react-native-iap` / `expo-iap` drop-in slot).
 * In `__DEV__` builds, simulates a one-time purchase for offline testing; in release builds,
 * throws a clear error until native StoreKit / Play Billing IAP SDK is wired.
 */
export const localStubBillingAdapter: BillingStoreAdapter = {
  providerName: 'storekit-play-billing-stub',

  async purchaseOneTimePro(productId: string): Promise<BillingPurchaseResult> {
    if (!isDevRuntime()) {
      throw new Error(
        'StoreKit / Google Play Billing is not configured in this build yet.'
      );
    }
    return {
      purchased: true,
      productId,
      transactionId: `dev-iap-${Crypto.randomUUID().slice(0, 8)}`,
      purchasedAtIso: new Date().toISOString(),
    };
  },

  async restoreOneTimePro(productId: string): Promise<BillingPurchaseResult> {
    const existing = await expoEntitlementStorage.readStoredEntitlement();
    if (existing?.tier === 'pro') {
      return {
        purchased: true,
        productId: existing.productId || productId,
        transactionId: existing.transactionId,
        purchasedAtIso: existing.purchasedAtIso,
      };
    }
    return {
      purchased: false,
      productId,
      transactionId: null,
      purchasedAtIso: null,
    };
  },
};

export const expoEntitlementService: EntitlementService =
  createEntitlementService(
    expoEntitlementStorage,
    localStubBillingAdapter,
    isDevRuntime()
  );
