import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';

import { KeyStoreAdapter, resolveOrCreateHexKey } from './keyValidator';

export const DB_KEY_STORAGE_ACCOUNT = 'docketpad.sqlcipher.master_key.v1';

const SECURE_STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

const expoSecureStoreAdapter: KeyStoreAdapter = {
  getItemAsync(account: string): Promise<string | null> {
    return SecureStore.getItemAsync(account, SECURE_STORE_OPTIONS);
  },
  setItemAsync(account: string, value: string): Promise<void> {
    return SecureStore.setItemAsync(account, value, SECURE_STORE_OPTIONS);
  },
};

let inFlightKeyPromise: Promise<string> | null = null;

/**
 * Retrieves the existing 256-bit SQLCipher hex key from hardware-backed SecureStore,
 * or generates and persists a new cryptographically random 32-byte (64-hex-char) key on first launch.
 * Serialized with an in-flight mutex so concurrent calls on first launch never race.
 */
export async function getOrCreateDatabaseKey(): Promise<string> {
  if (inFlightKeyPromise !== null) {
    return inFlightKeyPromise;
  }
  inFlightKeyPromise = resolveOrCreateHexKey(
    DB_KEY_STORAGE_ACCOUNT,
    expoSecureStoreAdapter,
    (byteCount) => Crypto.getRandomBytesAsync(byteCount)
  ).finally(() => {
    inFlightKeyPromise = null;
  });
  return inFlightKeyPromise;
}
