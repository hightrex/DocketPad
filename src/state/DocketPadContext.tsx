import * as FileSystem from 'expo-file-system';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';

import {
  seedDevDataIfEmpty,
  type BusinessProfile,
  type DatabaseExecutor,
  type DocketPadRepositories,
} from '../db';
import { getEncryptedDatabase } from '../db/client';
import {
  DEFAULT_FREE_ENTITLEMENT,
  type BusinessProfileFormInput,
  type EntitlementState,
  type EntitlementTier,
} from '../domain';
import { expoEntitlementService } from '../domain/expoEntitlements';
import { logger, scrubPiiString } from '../security';
import {
  saveOnboardingBusinessProfile,
  skipOnboardingBusinessProfile,
} from '../workflows/jobWorkspaceService';

export interface DocketPadContextValue {
  readonly isReady: boolean;
  readonly error: string | null;
  readonly executor: DatabaseExecutor | null;
  readonly repositories: DocketPadRepositories | null;
  readonly profile: BusinessProfile | null;
  readonly entitlement: EntitlementState;
  refreshProfile(): Promise<BusinessProfile | null>;
  saveProfile(input: BusinessProfileFormInput): Promise<BusinessProfile>;
  skipOnboarding(): Promise<BusinessProfile>;
  refreshEntitlement(): Promise<EntitlementState>;
  purchasePro(): Promise<EntitlementState>;
  restorePro(): Promise<EntitlementState>;
  setDevProOverride(tier: EntitlementTier | null): Promise<EntitlementState>;
  reloadDatabase(): Promise<void>;
}

const DocketPadContext = createContext<DocketPadContextValue | null>(null);

export function DocketPadProvider({
  children,
}: {
  readonly children: React.ReactNode;
}): React.JSX.Element {
  const [isReady, setIsReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [executor, setExecutor] = useState<DatabaseExecutor | null>(null);
  const [repositories, setRepositories] = useState<DocketPadRepositories | null>(null);
  const [profile, setProfile] = useState<BusinessProfile | null>(null);
  const [entitlement, setEntitlement] = useState<EntitlementState>(
    DEFAULT_FREE_ENTITLEMENT
  );

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const handle = await getEncryptedDatabase();
        if (__DEV__) {
          const seeded = await seedDevDataIfEmpty(
            handle.executor,
            handle.repositories
          );
          if (seeded && FileSystem.documentDirectory) {
            const docRoot = FileSystem.documentDirectory.endsWith('/')
              ? FileSystem.documentDirectory
              : `${FileSystem.documentDirectory}/`;
            const receiptsDir = `${docRoot}docketpad_media/receipts/`;
            const jobsDir = `${docRoot}docketpad_media/jobs/`;
            await FileSystem.makeDirectoryAsync(receiptsDir, {
              intermediates: true,
            });
            await FileSystem.makeDirectoryAsync(jobsDir, {
              intermediates: true,
            });
            // Valid minimal EXIF-free 1x1 JPEG for dev verification
            const minimalJpegBase64 =
              '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';
            const seedReceiptUri = `${receiptsDir}seed_bayside_receipt.jpg`;
            const seedProofUri = `${jobsDir}seed_bayside_proof.jpg`;
            await FileSystem.writeAsStringAsync(
              seedReceiptUri,
              minimalJpegBase64,
              { encoding: FileSystem.EncodingType.Base64 }
            );
            await FileSystem.writeAsStringAsync(
              seedProofUri,
              minimalJpegBase64,
              { encoding: FileSystem.EncodingType.Base64 }
            );
            const nowIso = new Date().toISOString();
            await handle.repositories.photos.create({
              id: 'photo-seed-receipt-1',
              job_id: 'job-seed-4',
              file_path: seedReceiptUri,
              type: 'receipt',
              include_on_pdf: false,
              caption: 'Pierlite LED Wholesale Tax Receipt',
              created_at: nowIso,
            });
            await handle.repositories.photos.create({
              id: 'photo-seed-proof-1',
              job_id: 'job-seed-4',
              file_path: seedProofUri,
              type: 'job_proof',
              include_on_pdf: true,
              caption: 'Basement Carpark IP65 LED Battens Installed',
              created_at: nowIso,
            });
          }
        }
        const [existingProfile, currentEntitlement] = await Promise.all([
          handle.repositories.businessProfile.get(),
          expoEntitlementService.getState().catch(() => DEFAULT_FREE_ENTITLEMENT),
        ]);
        if (!mounted) {
          return;
        }
        setExecutor(handle.executor);
        setRepositories(handle.repositories);
        setProfile(existingProfile);
        setEntitlement(currentEntitlement);
        setIsReady(true);
      } catch (err) {
        logger.error('Failed to initialize encrypted database');
        if (!mounted) {
          return;
        }
        const message =
          err instanceof Error
            ? scrubPiiString(err.message)
            : 'Unable to unlock encrypted local database.';
        setError(message);
        setIsReady(true);
      }
    })();

    return () => {
      mounted = false;
    };
  }, []);

  const refreshProfile = useCallback(async (): Promise<BusinessProfile | null> => {
    if (!repositories) {
      return null;
    }
    const loaded = await repositories.businessProfile.get();
    setProfile(loaded);
    return loaded;
  }, [repositories]);

  const saveProfile = useCallback(
    async (input: BusinessProfileFormInput): Promise<BusinessProfile> => {
      if (!repositories) {
        throw new Error('Encrypted database is not ready yet.');
      }
      const saved = await saveOnboardingBusinessProfile(
        repositories,
        input,
        profile
      );
      setProfile(saved);
      return saved;
    },
    [repositories, profile]
  );

  const skipOnboarding = useCallback(async (): Promise<BusinessProfile> => {
    if (!repositories) {
      throw new Error('Encrypted database is not ready yet.');
    }
    const skipped = await skipOnboardingBusinessProfile(repositories);
    setProfile(skipped);
    return skipped;
  }, [repositories]);

  const refreshEntitlement = useCallback(async (): Promise<EntitlementState> => {
    const next = await expoEntitlementService.getState();
    setEntitlement(next);
    return next;
  }, []);

  const purchasePro = useCallback(async (): Promise<EntitlementState> => {
    const next = await expoEntitlementService.purchasePro();
    setEntitlement(next);
    return next;
  }, []);

  const restorePro = useCallback(async (): Promise<EntitlementState> => {
    const next = await expoEntitlementService.restorePurchases();
    setEntitlement(next);
    return next;
  }, []);

  const setDevProOverride = useCallback(
    async (tier: EntitlementTier | null): Promise<EntitlementState> => {
      const next = await expoEntitlementService.setDevOverride(tier);
      setEntitlement(next);
      return next;
    },
    []
  );

  const reloadDatabase = useCallback(async (): Promise<void> => {
    const handle = await getEncryptedDatabase();
    const existingProfile = await handle.repositories.businessProfile.get();
    setExecutor(handle.executor);
    setRepositories(handle.repositories);
    setProfile(existingProfile);
    setError(null);
  }, []);

  const value = useMemo<DocketPadContextValue>(
    () => ({
      isReady,
      error,
      executor,
      repositories,
      profile,
      entitlement,
      refreshProfile,
      saveProfile,
      skipOnboarding,
      refreshEntitlement,
      purchasePro,
      restorePro,
      setDevProOverride,
      reloadDatabase,
    }),
    [
      isReady,
      error,
      executor,
      repositories,
      profile,
      entitlement,
      refreshProfile,
      saveProfile,
      skipOnboarding,
      refreshEntitlement,
      purchasePro,
      restorePro,
      setDevProOverride,
      reloadDatabase,
    ]
  );

  return (
    <DocketPadContext.Provider value={value}>
      {children}
    </DocketPadContext.Provider>
  );
}

export function useDocketPad(): DocketPadContextValue {
  const ctx = useContext(DocketPadContext);
  if (!ctx) {
    throw new Error('useDocketPad must be used inside <DocketPadProvider>.');
  }
  return ctx;
}
