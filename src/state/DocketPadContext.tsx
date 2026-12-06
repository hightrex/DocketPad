import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';

import type {
  BusinessProfile,
  DatabaseExecutor,
  DocketPadRepositories,
} from '../db';
import { getEncryptedDatabase } from '../db/client';
import type { BusinessProfileFormInput } from '../domain';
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
  refreshProfile(): Promise<BusinessProfile | null>;
  saveProfile(input: BusinessProfileFormInput): Promise<BusinessProfile>;
  skipOnboarding(): Promise<BusinessProfile>;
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

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const handle = await getEncryptedDatabase();
        const existingProfile = await handle.repositories.businessProfile.get();
        if (!mounted) {
          return;
        }
        setExecutor(handle.executor);
        setRepositories(handle.repositories);
        setProfile(existingProfile);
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

  const value = useMemo<DocketPadContextValue>(
    () => ({
      isReady,
      error,
      executor,
      repositories,
      profile,
      refreshProfile,
      saveProfile,
      skipOnboarding,
    }),
    [
      isReady,
      error,
      executor,
      repositories,
      profile,
      refreshProfile,
      saveProfile,
      skipOnboarding,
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
