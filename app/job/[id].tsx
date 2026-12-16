import * as Crypto from 'expo-crypto';
import {
  useFocusEffect,
  useLocalSearchParams,
  useNavigation,
  useRouter,
} from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import {
  FieldButton,
  FieldTextInput,
  FieldToggleRow,
  PhotoMarkupModal,
  SignatureKioskModal,
  TradePackWorkspaceCard,
  type SignatureCompletedPayload,
} from '../../src/components';
import type { Client, JobStatus, LineItem, Photo, PhotoType } from '../../src/db';
import {
  ALLOWED_MARKUP_PCTS,
  applyMarkupCents,
  calculateDocumentTotals,
  calculateRiggerShiftBreakdown,
  createEmptyRiggerMeta,
  formatCentsToDollars,
  MAX_LENGTHS,
  parseDollarsToCents,
  parseJobTradeMeta,
  serializeJobTradeMeta,
  sumActiveCreditsForInvoice,
  validateJobNotes,
  type JobTradeMeta,
  type RiggerShiftLineCandidate,
} from '../../src/domain';
import type { SignatureKioskPurpose } from '../../src/media/signatureSandbox';
import {
  assertSafeMediaFileDeletionPath,
  resolveSandboxedMediaPath,
} from '../../src/media/photoSandbox';
import {
  expoPhotoSandboxRuntime,
  pickOrCaptureImage,
  type ImageCaptureSource,
} from '../../src/media/expoPhotoSandbox';
import { useDocketPad } from '../../src/state/DocketPadContext';
import { ERGONOMICS, FIELD_COLORS } from '../../src/theme/tokens';
import { deleteJobLineItem } from '../../src/workflows/documentBuilderService';
import {
  addReceiptMarkupLineItem,
  attachSandboxedPhotoToJob,
  createInlineClientAndLinkToJob,
  ensureJobPersistedWithClient,
  FormValidationError,
  overwritePhotoWithMarkup,
  removeSandboxedPhoto,
  setPhotoIncludeOnPdf,
} from '../../src/workflows/jobWorkspaceService';

const STATUS_OPTIONS: readonly { readonly key: JobStatus; readonly label: string }[] = [
  { key: 'active', label: 'ACTIVE' },
  { key: 'quoted', label: 'QUOTED' },
  { key: 'invoiced', label: 'INVOICED' },
  { key: 'paid', label: 'PAID' },
];

export default function JobWorkspaceScreen(): React.JSX.Element {
  const router = useRouter();
  const navigation = useNavigation();
  const params = useLocalSearchParams<{ id?: string }>();
  const { isReady, executor, repositories, profile } = useDocketPad();

  const initialRouteId =
    typeof params.id === 'string' && params.id !== 'new' ? params.id : null;

  const [jobStatus, setJobStatus] = useState<JobStatus>('active');
  const [notes, setNotes] = useState('');
  const [tradeMeta, setTradeMeta] = useState<JobTradeMeta>({});
  const [clients, setClients] = useState<Client[]>([]);
  const [selectedClient, setSelectedClient] = useState<Client | null>(null);
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [lineItems, setLineItems] = useState<LineItem[]>([]);

  // Client picker / inline create state
  const [clientMode, setClientMode] = useState<'pick' | 'create'>('pick');
  const [clientSearch, setClientSearch] = useState('');
  const [newClientName, setNewClientName] = useState('');
  const [newClientPhone, setNewClientPhone] = useState('');
  const [newClientAddress, setNewClientAddress] = useState('');
  const [newClientAbn, setNewClientAbn] = useState('');
  const [clientErrors, setClientErrors] = useState<Record<string, string>>({});

  // Receipt-to-invoice state
  const [partDescription, setPartDescription] = useState('');
  const [receiptCostInput, setReceiptCostInput] = useState('');
  const [receiptIsTaxInclusive, setReceiptIsTaxInclusive] = useState(true);
  const [receiptErrors, setReceiptErrors] = useState<Record<string, string>>({});

  // Markup & Signature Kiosk modal state
  const [markupTargetPhoto, setMarkupTargetPhoto] = useState<Photo | null>(null);
  const [kioskPurpose, setKioskPurpose] =
    useState<SignatureKioskPurpose | null>(null);

  // Operational state
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);

  const notesSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tradeMetaSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeJobIdRef = useRef<string | null>(initialRouteId);
  const pendingJobCreationRef = useRef<Promise<string> | null>(null);
  const notesDirtyRef = useRef(false);
  const tradeMetaDirtyRef = useRef(false);
  const latestNotesRef = useRef('');
  const latestTradeMetaRef = useRef<JobTradeMeta>({});
  const hasLoadedOnceRef = useRef(false);

  useEffect(() => {
    if (initialRouteId !== null && initialRouteId !== activeJobIdRef.current) {
      activeJobIdRef.current = initialRouteId;
      notesDirtyRef.current = false;
      tradeMetaDirtyRef.current = false;
      hasLoadedOnceRef.current = false;
    }
  }, [initialRouteId]);

  // Disable navigation swipe-back gestures & hardware back while in Signature Kiosk Mode
  useEffect(() => {
    const kioskActive = kioskPurpose !== null;
    navigation.setOptions({ gestureEnabled: !kioskActive });
    if (!kioskActive) {
      return;
    }
    const unsubNav = navigation.addListener('beforeRemove', (e) => {
      e.preventDefault();
    });
    const backSub = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => {
      unsubNav();
      backSub.remove();
    };
  }, [kioskPurpose, navigation]);

  const setResolvedJobId = useCallback((id: string) => {
    activeJobIdRef.current = id;
  }, []);

  const loadWorkspace = useCallback(async () => {
    if (!repositories) {
      return;
    }
    if (!hasLoadedOnceRef.current) {
      setLoading(true);
    }
    setBannerError(null);
    try {
      const allClients = await repositories.clients.listAll();
      setClients(allClients);

      const targetJobId = activeJobIdRef.current ?? initialRouteId;
      if (targetJobId !== null) {
        const job = await repositories.jobs.getById(targetJobId);
        if (!job) {
          setBannerError('Job could not be found in encrypted database.');
          setLoading(false);
          return;
        }
        const [jobClient, jobPhotos, jobItems] = await Promise.all([
          repositories.clients.getById(job.client_id),
          repositories.photos.listByJobId(job.id),
          repositories.lineItems.listByJobId(job.id),
        ]);
        activeJobIdRef.current = job.id;
        setJobStatus(job.status);
        if (!notesDirtyRef.current) {
          const loadedNotes = job.notes ?? '';
          latestNotesRef.current = loadedNotes;
          setNotes(loadedNotes);
        }
        if (!tradeMetaDirtyRef.current) {
          const loadedMeta = parseJobTradeMeta(job.trade_meta_json);
          latestTradeMetaRef.current = loadedMeta;
          setTradeMeta(loadedMeta);
        }
        setSelectedClient(jobClient);
        setPhotos(jobPhotos);
        setLineItems(jobItems);
        if (!hasLoadedOnceRef.current && jobItems.length > 0 && jobItems[0]) {
          setReceiptIsTaxInclusive(jobItems[0].is_tax_inclusive);
        }
      } else if (!hasLoadedOnceRef.current && allClients.length === 0) {
        setClientMode('create');
      }
      hasLoadedOnceRef.current = true;
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : 'Unable to load job workspace.'
      );
    } finally {
      setLoading(false);
    }
  }, [repositories, initialRouteId]);

  useFocusEffect(
    useCallback(() => {
      if (isReady && repositories) {
        loadWorkspace();
      }
    }, [isReady, repositories, loadWorkspace])
  );

  useEffect(() => {
    return () => {
      if (notesSaveTimerRef.current) {
        clearTimeout(notesSaveTimerRef.current);
      }
      if (tradeMetaSaveTimerRef.current) {
        clearTimeout(tradeMetaSaveTimerRef.current);
      }
      if (
        (notesDirtyRef.current || tradeMetaDirtyRef.current) &&
        repositories &&
        activeJobIdRef.current !== null
      ) {
        notesDirtyRef.current = false;
        tradeMetaDirtyRef.current = false;
        const notesCheck = validateJobNotes(latestNotesRef.current);
        repositories.jobs
          .update(activeJobIdRef.current, {
            notes: notesCheck.ok
              ? notesCheck.value
              : latestNotesRef.current.slice(0, MAX_LENGTHS.JOB_NOTES),
            trade_meta_json: serializeJobTradeMeta(latestTradeMetaRef.current),
            updated_at: new Date().toISOString(),
          })
          .catch(() => undefined);
      }
    };
  }, [repositories]);

  const filteredClients = useMemo(() => {
    const term = clientSearch.trim().toLowerCase();
    if (term.length === 0) {
      return clients;
    }
    return clients.filter(
      (c) =>
        c.name.toLowerCase().includes(term) ||
        (c.phone ?? '').toLowerCase().includes(term)
    );
  }, [clients, clientSearch]);

  const jobProofPhotos = useMemo(
    () => photos.filter((p) => p.type === 'job_proof'),
    [photos]
  );
  const receiptPhotos = useMemo(
    () => photos.filter((p) => p.type === 'receipt'),
    [photos]
  );

  const totals = useMemo(
    () =>
      calculateDocumentTotals({
        lines: lineItems,
        gst_registered: Boolean(profile?.gst_registered),
        doc_type: jobStatus === 'quoted' ? 'quote' : 'invoice',
      }),
    [lineItems, profile?.gst_registered, jobStatus]
  );

  const parsedReceiptCostCents = useMemo(
    () => parseDollarsToCents(receiptCostInput),
    [receiptCostInput]
  );

  const showSuccessBanner = (msg: string) => {
    setBannerError(null);
    setBannerSuccess(msg);
  };

  /**
   * Ensures a persisted Job ID exists before attaching photos, receipts, notes, or line items.
   * Uses a ref + in-flight mutex so concurrent calls never create duplicate jobs.
   */
  const ensureActiveJobId = useCallback(
    async (overrideClient?: Client): Promise<string> => {
      if (!executor || !repositories) {
        throw new Error('Encrypted database is not ready.');
      }
      if (activeJobIdRef.current !== null) {
        return activeJobIdRef.current;
      }
      if (pendingJobCreationRef.current !== null) {
        return pendingJobCreationRef.current;
      }

      const creationPromise = (async (): Promise<string> => {
        try {
          const clientToUse = overrideClient ?? selectedClient;
          if (clientToUse) {
            const created = await ensureJobPersistedWithClient(
              executor,
              repositories,
              {
                existingJobId: null,
                existingClientId: clientToUse.id,
                notes: latestNotesRef.current,
                status: jobStatus,
                nowIso: new Date().toISOString(),
                generateId: () => Crypto.randomUUID(),
              }
            );
            notesDirtyRef.current = false;
            if (tradeMetaDirtyRef.current) {
              tradeMetaDirtyRef.current = false;
              await repositories.jobs.update(created.job.id, {
                trade_meta_json: serializeJobTradeMeta(
                  latestTradeMetaRef.current
                ),
                updated_at: new Date().toISOString(),
              });
            }
            setResolvedJobId(created.job.id);
            setSelectedClient(created.client);
            return created.job.id;
          }

          const created = await ensureJobPersistedWithClient(
            executor,
            repositories,
            {
              existingJobId: null,
              newClient: {
                name: newClientName,
                phone: newClientPhone,
                address: newClientAddress,
                abn: newClientAbn,
              },
              notes: latestNotesRef.current,
              status: jobStatus,
              nowIso: new Date().toISOString(),
              generateId: () => Crypto.randomUUID(),
            }
          );
          notesDirtyRef.current = false;
          if (tradeMetaDirtyRef.current) {
            tradeMetaDirtyRef.current = false;
            await repositories.jobs.update(created.job.id, {
              trade_meta_json: serializeJobTradeMeta(
                latestTradeMetaRef.current
              ),
              updated_at: new Date().toISOString(),
            });
          }
          setResolvedJobId(created.job.id);
          setSelectedClient(created.client);
          setClients((prev) => [created.client, ...prev]);
          setClientMode('pick');
          return created.job.id;
        } finally {
          pendingJobCreationRef.current = null;
        }
      })();

      pendingJobCreationRef.current = creationPromise;
      return creationPromise;
    },
    [
      executor,
      repositories,
      selectedClient,
      jobStatus,
      newClientName,
      newClientPhone,
      newClientAddress,
      newClientAbn,
      setResolvedJobId,
    ]
  );

  const handleSelectExistingClient = async (client: Client) => {
    if (!executor || !repositories) {
      return;
    }
    setBusyAction('client');
    setBannerError(null);
    setClientErrors({});
    try {
      const nowIso = new Date().toISOString();
      if (activeJobIdRef.current === null) {
        await ensureActiveJobId(client);
      } else {
        await ensureJobPersistedWithClient(executor, repositories, {
          existingJobId: activeJobIdRef.current,
          clientId: client.id,
          notes: latestNotesRef.current,
          status: jobStatus,
          nowIso,
          generateId: () => Crypto.randomUUID(),
        });
        notesDirtyRef.current = false;
        setSelectedClient(client);
      }
      showSuccessBanner(`Client set to ${client.name}`);
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : 'Unable to select client.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateInlineClient = async () => {
    if (!executor || !repositories) {
      return;
    }
    setBusyAction('client');
    setBannerError(null);
    setClientErrors({});
    try {
      const nowIso = new Date().toISOString();
      if (activeJobIdRef.current === null) {
        const result = await ensureJobPersistedWithClient(executor, repositories, {
          existingJobId: null,
          newClient: {
            name: newClientName,
            phone: newClientPhone,
            address: newClientAddress,
            abn: newClientAbn,
          },
          notes: latestNotesRef.current,
          status: jobStatus,
          nowIso,
          generateId: () => Crypto.randomUUID(),
        });
        notesDirtyRef.current = false;
        if (tradeMetaDirtyRef.current) {
          tradeMetaDirtyRef.current = false;
          await repositories.jobs.update(result.job.id, {
            trade_meta_json: serializeJobTradeMeta(latestTradeMetaRef.current),
            updated_at: nowIso,
          });
        }
        setResolvedJobId(result.job.id);
        setSelectedClient(result.client);
        setClients((prev) => [result.client, ...prev]);
        setClientMode('pick');
        setNewClientName('');
        setNewClientPhone('');
        setNewClientAddress('');
        setNewClientAbn('');
        showSuccessBanner(`Client "${result.client.name}" & job saved.`);
      } else {
        const createdClient = await createInlineClientAndLinkToJob(
          executor,
          repositories,
          {
            jobId: activeJobIdRef.current,
            newClient: {
              name: newClientName,
              phone: newClientPhone,
              address: newClientAddress,
              abn: newClientAbn,
            },
            nowIso,
            generateId: () => Crypto.randomUUID(),
          }
        );
        setSelectedClient(createdClient);
        setClients((prev) => [createdClient, ...prev]);
        setClientMode('pick');
        setNewClientName('');
        setNewClientPhone('');
        setNewClientAddress('');
        setNewClientAbn('');
        showSuccessBanner(`Client "${createdClient.name}" linked to job.`);
      }
    } catch (err) {
      if (err instanceof FormValidationError) {
        setClientErrors(err.fieldErrors);
      } else {
        setBannerError(
          err instanceof Error ? err.message : 'Unable to save new client.'
        );
      }
    } finally {
      setBusyAction(null);
    }
  };

  const persistNotesNow = useCallback(
    async (textToSave: string) => {
      if (!repositories || activeJobIdRef.current === null) {
        return;
      }
      const notesCheck = validateJobNotes(textToSave);
      if (!notesCheck.ok) {
        setBannerError(notesCheck.errors.notes ?? 'Invalid job notes.');
        return;
      }
      try {
        notesDirtyRef.current = false;
        await repositories.jobs.update(activeJobIdRef.current, {
          notes: notesCheck.value,
          updated_at: new Date().toISOString(),
        });
      } catch (err) {
        setBannerError(
          err instanceof Error ? err.message : 'Failed to save job notes.'
        );
      }
    },
    [repositories]
  );

  const handleNotesChange = (nextText: string) => {
    latestNotesRef.current = nextText;
    notesDirtyRef.current = true;
    setNotes(nextText);
    if (notesSaveTimerRef.current) {
      clearTimeout(notesSaveTimerRef.current);
    }
    if (activeJobIdRef.current !== null) {
      notesSaveTimerRef.current = setTimeout(() => {
        persistNotesNow(nextText);
      }, 450);
    }
  };

  const persistTradeMetaNow = useCallback(
    async (metaToSave: JobTradeMeta) => {
      if (!repositories || activeJobIdRef.current === null) {
        return;
      }
      try {
        tradeMetaDirtyRef.current = false;
        await repositories.jobs.update(activeJobIdRef.current, {
          trade_meta_json: serializeJobTradeMeta(metaToSave),
          updated_at: new Date().toISOString(),
        });
      } catch (err) {
        setBannerError(
          err instanceof Error ? err.message : 'Failed to save trade pack fields.'
        );
      }
    },
    [repositories]
  );

  const handleTradeMetaChange = useCallback(
    (nextMeta: JobTradeMeta) => {
      latestTradeMetaRef.current = nextMeta;
      tradeMetaDirtyRef.current = true;
      setTradeMeta(nextMeta);
      if (tradeMetaSaveTimerRef.current) {
        clearTimeout(tradeMetaSaveTimerRef.current);
      }
      if (activeJobIdRef.current !== null) {
        tradeMetaSaveTimerRef.current = setTimeout(() => {
          persistTradeMetaNow(nextMeta);
        }, 400);
      }
    },
    [persistTradeMetaNow]
  );

  const handleBackToRadar = async () => {
    if (notesSaveTimerRef.current) {
      clearTimeout(notesSaveTimerRef.current);
    }
    if (tradeMetaSaveTimerRef.current) {
      clearTimeout(tradeMetaSaveTimerRef.current);
    }
    if (
      activeJobIdRef.current === null &&
      (selectedClient !== null || newClientName.trim().length > 0)
    ) {
      try {
        await ensureActiveJobId();
      } catch (err) {
        if (err instanceof FormValidationError) {
          setClientErrors(err.fieldErrors);
          setBannerError(err.message);
          return;
        }
      }
    }
    if (notesDirtyRef.current && activeJobIdRef.current !== null) {
      await persistNotesNow(latestNotesRef.current);
    }
    if (tradeMetaDirtyRef.current && activeJobIdRef.current !== null) {
      await persistTradeMetaNow(latestTradeMetaRef.current);
    }
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/');
    }
  };

  const handleStatusChange = async (nextStatus: JobStatus) => {
    if (
      (nextStatus === 'invoiced' || nextStatus === 'paid') &&
      repositories
    ) {
      if (activeJobIdRef.current === null) {
        setBannerError(
          `Issue an invoice in Quote / Invoice Builder before marking this job ${nextStatus.toUpperCase()}.`
        );
        return;
      }
      try {
        const docs = await repositories.documents.listByJobId(
          activeJobIdRef.current
        );
        const hasNonVoidInvoice = docs.some(
          (d) => d.doc_type === 'invoice' && d.status !== 'void'
        );
        if (!hasNonVoidInvoice && (nextStatus === 'invoiced' || lineItems.length > 0)) {
          setBannerError(
            `Issue an invoice in Quote / Invoice Builder before marking this job ${nextStatus.toUpperCase()} (required for BAS & revenue tracking).`
          );
          return;
        }
        if (nextStatus === 'paid') {
          const hasUnpaidInvoice = docs.some((d) => {
            if (
              d.doc_type !== 'invoice' ||
              d.status === 'void' ||
              d.status === 'paid'
            ) {
              return false;
            }
            const credited = sumActiveCreditsForInvoice(docs, d.id);
            return d.total_cents - d.amount_paid_cents - credited > 0;
          });
          if (hasUnpaidInvoice) {
            setBannerError(
              'This job has an unpaid invoice. Open Quote / Invoice Builder to record payment.'
            );
            return;
          }
        }
      } catch (err) {
        setBannerError(
          err instanceof Error
            ? err.message
            : 'Unable to verify invoice payment status.'
        );
        return;
      }
    }
    setJobStatus(nextStatus);
    if (!repositories || activeJobIdRef.current === null) {
      return;
    }
    try {
      await repositories.jobs.update(activeJobIdRef.current, {
        status: nextStatus,
        updated_at: new Date().toISOString(),
      });
      showSuccessBanner(`Job status updated to ${nextStatus.toUpperCase()}`);
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : 'Unable to update job status.'
      );
    }
  };

  const handleCaptureSandboxedPhoto = async (
    source: ImageCaptureSource,
    photoType: PhotoType
  ) => {
    if (!repositories) {
      return;
    }
    if (
      !selectedClient &&
      activeJobIdRef.current === null &&
      newClientName.trim().length === 0
    ) {
      setBannerError('Pick or create a client first before attaching photos.');
      return;
    }

    setBusyAction(photoType === 'receipt' ? 'receipt-photo' : 'job-photo');
    setBannerError(null);
    try {
      const captured = await pickOrCaptureImage(source);
      if (!captured) {
        return;
      }

      const jobId = await ensureActiveJobId();
      const savedPhoto = await attachSandboxedPhotoToJob(
        repositories,
        expoPhotoSandboxRuntime,
        {
          jobId,
          source: captured,
          type: photoType,
          includeOnPdf: photoType === 'job_proof',
          nowIso: new Date().toISOString(),
        }
      );

      setPhotos((prev) => [...prev, savedPhoto]);
      showSuccessBanner(
        photoType === 'receipt'
          ? 'Receipt saved privately in sandbox (EXIF stripped, never on PDF).'
          : 'Photo compressed, EXIF-stripped & saved in private sandbox.'
      );
    } catch (err) {
      if (err instanceof FormValidationError) {
        setClientErrors(err.fieldErrors);
      } else {
        setBannerError(
          err instanceof Error ? err.message : 'Photo capture failed.'
        );
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleIncludeOnPdf = async (photo: Photo, nextVal: boolean) => {
    if (!repositories) {
      return;
    }
    try {
      const updated = await setPhotoIncludeOnPdf(repositories, photo.id, nextVal);
      setPhotos((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : 'Unable to update PDF toggle.'
      );
    }
  };

  const handleDeletePhoto = async (photo: Photo) => {
    if (!repositories) {
      return;
    }
    try {
      await removeSandboxedPhoto(
        repositories,
        expoPhotoSandboxRuntime,
        photo.id,
        new Date().toISOString()
      );
      setPhotos((prev) => prev.filter((p) => p.id !== photo.id));
      showSuccessBanner('Photo deleted from encrypted job & private sandbox.');
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : 'Unable to delete photo.'
      );
    }
  };

  const handleSaveMarkup = async (flattenedUri: string) => {
    if (!repositories || !markupTargetPhoto) {
      return;
    }
    const updated = await overwritePhotoWithMarkup(
      repositories,
      expoPhotoSandboxRuntime,
      {
        photoId: markupTargetPhoto.id,
        flattenedUri,
        nowIso: new Date().toISOString(),
      }
    );
    setPhotos((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
    setMarkupTargetPhoto(null);
    showSuccessBanner('Red markup flattened & saved (EXIF stripped).');
  };

  const handleQuickMarkupPart = async (markupPct: number) => {
    if (!executor || !repositories) {
      return;
    }
    if (
      !selectedClient &&
      activeJobIdRef.current === null &&
      newClientName.trim().length === 0
    ) {
      setReceiptErrors({
        cost: 'Pick or create a client first before adding billable parts.',
      });
      return;
    }

    setBusyAction(`markup-${markupPct}`);
    setReceiptErrors({});
    setBannerError(null);
    try {
      const jobId = await ensureActiveJobId();
      const item = await addReceiptMarkupLineItem(executor, repositories, {
        jobId,
        costInput: receiptCostInput,
        descriptionInput: partDescription,
        markupPct,
        isTaxInclusive: receiptIsTaxInclusive,
        gstRegistered: Boolean(profile?.gst_registered),
        nowIso: new Date().toISOString(),
        generateId: () => Crypto.randomUUID(),
      });

      setLineItems((prev) => [...prev, item]);
      setPartDescription('');
      setReceiptCostInput('');
      showSuccessBanner(
        `Added "${item.description}" (${formatCentsToDollars(item.unit_price_cents)} with +${markupPct}% markup).`
      );
    } catch (err) {
      if (err instanceof FormValidationError) {
        setReceiptErrors(err.fieldErrors);
      } else {
        setBannerError(
          err instanceof Error ? err.message : 'Unable to add marked-up part.'
        );
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteLineItem = async (itemId: string) => {
    if (!executor || !repositories) {
      return;
    }
    try {
      if (activeJobIdRef.current !== null) {
        await deleteJobLineItem(executor, repositories, {
          lineItemId: itemId,
          jobId: activeJobIdRef.current,
          nowIso: new Date().toISOString(),
        });
      } else {
        await repositories.lineItems.deleteById(itemId);
      }
      setLineItems((prev) => prev.filter((item) => item.id !== itemId));
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : 'Unable to remove line item.'
      );
    }
  };

  const handleAddAuthorisedLineItem = async (paramsAuth: {
    readonly description: string;
    readonly priceCents: number;
  }) => {
    if (!executor || !repositories) {
      return;
    }
    if (
      !selectedClient &&
      activeJobIdRef.current === null &&
      newClientName.trim().length === 0
    ) {
      setBannerError(
        'Pick or create a client first before adding billable items.'
      );
      return;
    }
    const jobId = await ensureActiveJobId();
    const newItem: LineItem = {
      id: Crypto.randomUUID(),
      job_id: jobId,
      type: 'labour',
      description: paramsAuth.description.slice(
        0,
        MAX_LENGTHS.LINE_ITEM_DESCRIPTION
      ),
      qty: 1,
      unit_price_cents: paramsAuth.priceCents,
      is_tax_inclusive: receiptIsTaxInclusive,
      gst_applicable: Boolean(profile?.gst_registered),
      cost_price_cents: null,
    };
    await repositories.lineItems.create(newItem);
    await repositories.jobs.update(jobId, {
      trade_meta_json: serializeJobTradeMeta(latestTradeMetaRef.current),
      updated_at: new Date().toISOString(),
    });
    setLineItems((prev) => [...prev, newItem]);
    showSuccessBanner('Authorised work logged & added to billable items.');
  };

  const handleApplyRiggerShiftLines = async (
    candidates: readonly RiggerShiftLineCandidate[]
  ) => {
    if (!executor || !repositories || candidates.length === 0) {
      return;
    }
    if (
      !selectedClient &&
      activeJobIdRef.current === null &&
      newClientName.trim().length === 0
    ) {
      setBannerError(
        'Pick or create a client first before applying shift rates.'
      );
      return;
    }
    try {
      const jobId = await ensureActiveJobId();
      const created: LineItem[] = [];
      for (const c of candidates) {
        const li: LineItem = {
          id: Crypto.randomUUID(),
          job_id: jobId,
          type: c.type,
          description: c.description,
          qty: c.qty,
          unit_price_cents: c.unit_price_cents,
          is_tax_inclusive: receiptIsTaxInclusive,
          gst_applicable: Boolean(profile?.gst_registered),
          cost_price_cents: null,
        };
        await repositories.lineItems.create(li);
        created.push(li);
      }
      await repositories.jobs.update(jobId, {
        trade_meta_json: serializeJobTradeMeta(latestTradeMetaRef.current),
        updated_at: new Date().toISOString(),
      });
      setLineItems((prev) => [...prev, ...created]);
      showSuccessBanner(
        `Added ${created.length} shift & allowance line item${created.length === 1 ? '' : 's'}.`
      );
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : 'Unable to apply shift lines.'
      );
    }
  };

  const handleOpenKiosk = async (purpose: SignatureKioskPurpose) => {
    if (!repositories) {
      return;
    }
    if (
      !selectedClient &&
      activeJobIdRef.current === null &&
      newClientName.trim().length === 0
    ) {
      setBannerError('Pick or create a client first before opening Signature Kiosk.');
      return;
    }
    try {
      const jobId = await ensureActiveJobId();
      if (tradeMetaDirtyRef.current) {
        tradeMetaDirtyRef.current = false;
        await repositories.jobs.update(jobId, {
          trade_meta_json: serializeJobTradeMeta(latestTradeMetaRef.current),
          updated_at: new Date().toISOString(),
        });
      }
      setKioskPurpose(purpose);
    } catch (err) {
      if (err instanceof FormValidationError) {
        setClientErrors(err.fieldErrors);
      } else {
        setBannerError(
          err instanceof Error ? err.message : 'Unable to open Signature Kiosk.'
        );
      }
    }
  };

  const handleCompleteKioskSignature = async (
    payload: SignatureCompletedPayload
  ) => {
    if (!repositories) {
      throw new Error('Encrypted database is not ready.');
    }
    const jobId = await ensureActiveJobId();

    if (kioskPurpose === 'sign_timesheet') {
      const baseRigger =
        latestTradeMetaRef.current.rigger ?? createEmptyRiggerMeta();
      const oldSigPath = baseRigger.supervisor_signature_path;
      const nextMeta: JobTradeMeta = {
        ...latestTradeMetaRef.current,
        rigger: {
          ...baseRigger,
          include_timesheet_page: true,
          supervisor_name:
            payload.signerName || baseRigger.supervisor_name,
          supervisor_signature_path: payload.signaturePath,
          supervisor_signed_at: payload.signedAtIso,
        },
      };
      latestTradeMetaRef.current = nextMeta;
      tradeMetaDirtyRef.current = false;
      setTradeMeta(nextMeta);
      await repositories.jobs.update(jobId, {
        trade_meta_json: serializeJobTradeMeta(nextMeta),
        updated_at: payload.signedAtIso,
      });
      if (oldSigPath && oldSigPath !== payload.signaturePath) {
        try {
          const resolvedOldSig =
            resolveSandboxedMediaPath(
              oldSigPath,
              expoPhotoSandboxRuntime.documentDirectory
            ) ?? oldSigPath;
          if (resolvedOldSig !== payload.signaturePath) {
            assertSafeMediaFileDeletionPath(
              resolvedOldSig,
              expoPhotoSandboxRuntime.documentDirectory
            );
            await expoPhotoSandboxRuntime.deleteFileIdempotent(resolvedOldSig);
          }
        } catch {
          // Ignore non-sandbox legacy path.
        }
      }
      return;
    }

    const oldQuoteSigPath =
      latestTradeMetaRef.current.quote_approval?.signature_path ?? null;
    const nextMeta: JobTradeMeta = {
      ...latestTradeMetaRef.current,
      quote_approval: {
        signer_name: payload.signerName,
        signature_path: payload.signaturePath,
        signed_at: payload.signedAtIso,
      },
    };
    latestTradeMetaRef.current = nextMeta;
    tradeMetaDirtyRef.current = false;
    setTradeMeta(nextMeta);
    await repositories.jobs.update(jobId, {
      trade_meta_json: serializeJobTradeMeta(nextMeta),
      updated_at: payload.signedAtIso,
    });

    const docs = await repositories.documents.listByJobId(jobId);
    const activeQuote = docs.find(
      (d) => d.doc_type === 'quote' && d.status !== 'void'
    );
    if (activeQuote) {
      await repositories.documents.update(activeQuote.id, {
        signature_path: payload.signaturePath,
      });
    }
    const resolvedOldQuoteSig = oldQuoteSigPath
      ? (resolveSandboxedMediaPath(
          oldQuoteSigPath,
          expoPhotoSandboxRuntime.documentDirectory
        ) ?? oldQuoteSigPath)
      : null;
    if (
      resolvedOldQuoteSig &&
      resolvedOldQuoteSig !== payload.signaturePath &&
      !docs.some((d) => {
        if (d.id === activeQuote?.id || !d.signature_path) {
          return false;
        }
        const resolvedDocSig =
          resolveSandboxedMediaPath(
            d.signature_path,
            expoPhotoSandboxRuntime.documentDirectory
          ) ?? d.signature_path;
        return resolvedDocSig === resolvedOldQuoteSig;
      })
    ) {
      try {
        assertSafeMediaFileDeletionPath(
          resolvedOldQuoteSig,
          expoPhotoSandboxRuntime.documentDirectory
        );
        await expoPhotoSandboxRuntime.deleteFileIdempotent(resolvedOldQuoteSig);
      } catch {
        // Ignore non-sandbox legacy path.
      }
    }
  };

  const handleOpenBuilder = async () => {
    if (!executor || !repositories) {
      return;
    }
    setBusyAction('open-builder');
    setBannerError(null);
    setClientErrors({});
    try {
      if (notesSaveTimerRef.current) {
        clearTimeout(notesSaveTimerRef.current);
      }
      if (tradeMetaSaveTimerRef.current) {
        clearTimeout(tradeMetaSaveTimerRef.current);
      }
      const jobId = await ensureActiveJobId();
      if (notesDirtyRef.current || tradeMetaDirtyRef.current) {
        const notesCheck = validateJobNotes(latestNotesRef.current);
        if (!notesCheck.ok) {
          setBannerError(notesCheck.errors.notes ?? 'Invalid job notes.');
          return;
        }
        notesDirtyRef.current = false;
        tradeMetaDirtyRef.current = false;
        await repositories.jobs.update(jobId, {
          status: jobStatus,
          notes: notesCheck.value,
          trade_meta_json: serializeJobTradeMeta(latestTradeMetaRef.current),
          updated_at: new Date().toISOString(),
        });
      }
      router.push({
        pathname: '/builder/[jobId]',
        params: { jobId },
      });
    } catch (err) {
      if (err instanceof FormValidationError) {
        setClientErrors(err.fieldErrors);
        setBannerError(err.message);
      } else {
        setBannerError(
          err instanceof Error
            ? err.message
            : 'Unable to open Quote / Invoice Builder.'
        );
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveJobAndReturn = async () => {
    if (!executor || !repositories) {
      return;
    }
    setBusyAction('save-job');
    setBannerError(null);
    setClientErrors({});
    try {
      if (notesSaveTimerRef.current) {
        clearTimeout(notesSaveTimerRef.current);
      }
      if (tradeMetaSaveTimerRef.current) {
        clearTimeout(tradeMetaSaveTimerRef.current);
      }
      const jobId = await ensureActiveJobId();
      const notesCheck = validateJobNotes(latestNotesRef.current);
      if (!notesCheck.ok) {
        setBannerError(notesCheck.errors.notes ?? 'Invalid job notes.');
        return;
      }
      notesDirtyRef.current = false;
      tradeMetaDirtyRef.current = false;
      await repositories.jobs.update(jobId, {
        status: jobStatus,
        notes: notesCheck.value,
        trade_meta_json: serializeJobTradeMeta(latestTradeMetaRef.current),
        updated_at: new Date().toISOString(),
      });
      router.replace('/');
    } catch (err) {
      if (err instanceof FormValidationError) {
        setClientErrors(err.fieldErrors);
        setBannerError(err.message);
      } else {
        setBannerError(
          err instanceof Error ? err.message : 'Unable to save job.'
        );
      }
    } finally {
      setBusyAction(null);
    }
  };

  if (loading) {
    return (
      <SafeAreaView style={styles.root}>
        <View style={styles.centerLoading}>
          <ActivityIndicator size="large" color={FIELD_COLORS.amber} />
          <Text style={styles.loadingLabel}>Loading Job Workspace...</Text>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.root}>
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        {/* Top Header */}
        <View style={styles.topHeader}>
          <FieldButton
            label="← RADAR"
            variant="secondary"
            onPress={handleBackToRadar}
            style={styles.backButton}
          />
          <View style={styles.headerTitleWrap}>
            <Text style={styles.headerTitle} numberOfLines={1}>
              {selectedClient ? selectedClient.name : 'NEW JOB WORKSPACE'}
            </Text>
            <Text style={styles.headerSub}>
              {totals.documentTitle} • {formatCentsToDollars(totals.total_cents)}
            </Text>
          </View>
        </View>

        {/* Status Selector Pills */}
        <View style={styles.statusRow}>
          {STATUS_OPTIONS.map((opt) => {
            const selected = jobStatus === opt.key;
            return (
              <Pressable
                key={opt.key}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => handleStatusChange(opt.key)}
                style={({ pressed }) => [
                  styles.statusPill,
                  selected && styles.statusPillSelected,
                  pressed && styles.pressed,
                ]}
              >
                <Text
                  style={[
                    styles.statusPillText,
                    selected && styles.statusPillTextSelected,
                  ]}
                >
                  {opt.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {bannerError ? (
          <View style={styles.errorBanner}>
            <Text style={styles.errorBannerText}>{bannerError}</Text>
          </View>
        ) : null}
        {bannerSuccess ? (
          <View style={styles.successBanner}>
            <Text style={styles.successBannerText}>{bannerSuccess}</Text>
          </View>
        ) : null}

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          {/* SECTION 1: CLIENT QUICK-PICK OR INLINE CREATE */}
          <View style={styles.card}>
            <Text style={styles.sectionTitle}>1. CLIENT</Text>

            {selectedClient ? (
              <View style={styles.selectedClientBox}>
                <Text style={styles.selectedClientName}>
                  {selectedClient.name}
                </Text>
                {selectedClient.phone ? (
                  <Text style={styles.selectedClientMeta}>
                    Phone: {selectedClient.phone}
                  </Text>
                ) : null}
                {selectedClient.address ? (
                  <Text style={styles.selectedClientMeta}>
                    Addr: {selectedClient.address}
                  </Text>
                ) : null}
                {selectedClient.abn ? (
                  <Text style={styles.selectedClientMeta}>
                    ABN: {selectedClient.abn}
                  </Text>
                ) : null}
              </View>
            ) : (
              <Text style={styles.helperNote}>
                Pick an existing client or create one inline below.
              </Text>
            )}

            <View style={styles.modeRow}>
              <FieldButton
                label="PICK EXISTING"
                variant={clientMode === 'pick' ? 'primary' : 'secondary'}
                onPress={() => setClientMode('pick')}
                style={styles.halfBtn}
              />
              <FieldButton
                label="+ NEW CLIENT"
                variant={clientMode === 'create' ? 'primary' : 'secondary'}
                onPress={() => setClientMode('create')}
                style={styles.halfBtn}
              />
            </View>

            {clientMode === 'pick' ? (
              <View>
                <FieldTextInput
                  label="Search Clients"
                  value={clientSearch}
                  onChangeText={setClientSearch}
                  maxLength={MAX_LENGTHS.CLIENT_SEARCH}
                  placeholder="Type client name or phone..."
                />
                {filteredClients.length === 0 ? (
                  <Text style={styles.helperNote}>
                    No matching clients yet. Tap + NEW CLIENT above.
                  </Text>
                ) : (
                  filteredClients.slice(0, 8).map((c) => {
                    const isSelected = selectedClient?.id === c.id;
                    return (
                      <Pressable
                        key={c.id}
                        accessibilityRole="button"
                        onPress={() => handleSelectExistingClient(c)}
                        style={({ pressed }) => [
                          styles.clientPickRow,
                          isSelected && styles.clientPickRowSelected,
                          pressed && styles.pressed,
                        ]}
                      >
                        <View style={styles.flex}>
                          <Text
                            style={[
                              styles.clientPickName,
                              isSelected && styles.clientPickNameSelected,
                            ]}
                          >
                            {c.name}
                          </Text>
                          {c.phone || c.address ? (
                            <Text
                              style={[
                                styles.clientPickMeta,
                                isSelected && styles.clientPickMetaSelected,
                              ]}
                              numberOfLines={1}
                            >
                              {[c.phone, c.address].filter(Boolean).join(' • ')}
                            </Text>
                          ) : null}
                        </View>
                        <Text
                          style={[
                            styles.selectBadge,
                            isSelected && styles.selectBadgeSelected,
                          ]}
                        >
                          {isSelected ? 'SELECTED' : 'SELECT'}
                        </Text>
                      </Pressable>
                    );
                  })
                )}
              </View>
            ) : (
              <View>
                <FieldTextInput
                  label="Client Name *"
                  value={newClientName}
                  onChangeText={setNewClientName}
                  maxLength={MAX_LENGTHS.CLIENT_NAME}
                  placeholder="e.g. Jimbo's Civil Pty Ltd"
                  autoCapitalize="words"
                  error={clientErrors.name}
                />
                <FieldTextInput
                  label="Phone"
                  value={newClientPhone}
                  onChangeText={setNewClientPhone}
                  maxLength={MAX_LENGTHS.CLIENT_PHONE}
                  placeholder="0412 345 678"
                  keyboardType="phone-pad"
                  sensitive
                  error={clientErrors.phone}
                />
                <FieldTextInput
                  label="Site / Billing Address"
                  value={newClientAddress}
                  onChangeText={setNewClientAddress}
                  maxLength={MAX_LENGTHS.CLIENT_ADDRESS}
                  placeholder="14 Industrial Dr, Welshpool WA"
                  error={clientErrors.address}
                />
                <FieldTextInput
                  label="Client ABN (Optional)"
                  value={newClientAbn}
                  onChangeText={setNewClientAbn}
                  maxLength={MAX_LENGTHS.CLIENT_ABN_INPUT}
                  placeholder="11 digits (required >= $1,000 GST)"
                  keyboardType="number-pad"
                  sensitive
                  error={clientErrors.abn}
                />
                <FieldButton
                  label="SAVE & SELECT CLIENT"
                  variant="primary"
                  loading={busyAction === 'client'}
                  onPress={handleCreateInlineClient}
                />
              </View>
            )}
          </View>

          {/* SECTION 2: LARGE NOTES INPUT (OFFLINE DICTATION READY) */}
          <View style={styles.card}>
            <Text style={styles.sectionTitle}>2. JOB NOTES (DICTATION READY)</Text>
            <FieldTextInput
              label="Work Performed / Faults / Serial #"
              value={notes}
              onChangeText={handleNotesChange}
              onBlur={() => persistNotesNow(notes)}
              maxLength={MAX_LENGTHS.JOB_NOTES}
              multiline
              minInputHeight={148}
              placeholder="Tap the keyboard mic to dictate offline notes on site..."
              helperText="Uses your device keyboard's offline speech-to-text dictation."
            />
          </View>

          {/* MODULAR TRADE PACK SECTION */}
          <TradePackWorkspaceCard
            tradePack={profile?.trade_pack ?? 'general'}
            tradeMeta={tradeMeta}
            onChangeTradeMeta={handleTradeMetaChange}
            onAddAuthorisedLineItem={handleAddAuthorisedLineItem}
            onApplyRiggerShiftLines={handleApplyRiggerShiftLines}
            onRequestSupervisorSignatureKiosk={() =>
              handleOpenKiosk('sign_timesheet')
            }
            generateId={() => Crypto.randomUUID()}
          />

          {/* SECTION 3: SANDBOXED JOB PHOTOS & RED MARKUP */}
          <View style={styles.card}>
            <Text style={styles.sectionTitle}>
              3. JOB PHOTOS (PRIVATE SANDBOX • EXIF STRIPPED)
            </Text>
            <Text style={styles.helperNote}>
              Compressed to max 1600px JPEG with GPS/EXIF stripped. Stored only in app-private storage (never Camera Roll).
            </Text>

            <View style={styles.modeRow}>
              <FieldButton
                label="📷 TAKE PHOTO"
                variant="primary"
                loading={busyAction === 'job-photo'}
                onPress={() => handleCaptureSandboxedPhoto('camera', 'job_proof')}
                style={styles.halfBtn}
              />
              <FieldButton
                label="🖼️ GALLERY"
                variant="secondary"
                loading={busyAction === 'job-photo'}
                onPress={() => handleCaptureSandboxedPhoto('gallery', 'job_proof')}
                style={styles.halfBtn}
              />
            </View>

            {jobProofPhotos.map((photo) => {
              const resolvedProofUri =
                resolveSandboxedMediaPath(
                  photo.file_path,
                  expoPhotoSandboxRuntime.documentDirectory
                ) ?? photo.file_path;
              return (
              <View key={photo.id} style={styles.photoCard}>
                <Image
                  source={{ uri: resolvedProofUri }}
                  style={styles.photoPreview}
                  resizeMode="cover"
                />
                <View style={styles.photoActionRow}>
                  <FieldButton
                    label="✏️ RED MARKUP"
                    variant="outline"
                    onPress={() => setMarkupTargetPhoto(photo)}
                    style={styles.markupBtn}
                  />
                  <FieldButton
                    label="DELETE"
                    variant="danger"
                    onPress={() => handleDeletePhoto(photo)}
                    style={styles.deleteBtn}
                  />
                </View>
                <FieldToggleRow
                  label="Include on PDF"
                  description="Show this job photo on customer Quote / Invoice PDF"
                  value={photo.include_on_pdf}
                  onValueChange={(val) => handleToggleIncludeOnPdf(photo, val)}
                  yesLabel="YES"
                  noLabel="NO"
                />
              </View>
              );
            })}
          </View>

          {/* SECTION 4: PARTS RECEIPT TO INVOICE */}
          <View style={styles.card}>
            <Text style={styles.sectionTitle}>4. PARTS RECEIPT TO INVOICE</Text>
            <Text style={styles.helperNote}>
              Receipts stay strictly private inside the encrypted sandbox and are NEVER printed on customer PDFs.
            </Text>

            <View style={styles.modeRow}>
              <FieldButton
                label="🧾 SNAP RECEIPT"
                variant="secondary"
                loading={busyAction === 'receipt-photo'}
                onPress={() => handleCaptureSandboxedPhoto('camera', 'receipt')}
                style={styles.halfBtn}
              />
              <FieldButton
                label="📂 RECEIPT GALLERY"
                variant="secondary"
                loading={busyAction === 'receipt-photo'}
                onPress={() => handleCaptureSandboxedPhoto('gallery', 'receipt')}
                style={styles.halfBtn}
              />
            </View>

            {receiptPhotos.map((receipt) => {
              const resolvedReceiptUri =
                resolveSandboxedMediaPath(
                  receipt.file_path,
                  expoPhotoSandboxRuntime.documentDirectory
                ) ?? receipt.file_path;
              return (
              <View key={receipt.id} style={styles.receiptRow}>
                <Image
                  source={{ uri: resolvedReceiptUri }}
                  style={styles.receiptThumb}
                  resizeMode="cover"
                />
                <View style={styles.flex}>
                  <Text style={styles.receiptBadge}>
                    PRIVATE RECEIPT • NEVER ON PDF
                  </Text>
                  <Text style={styles.receiptMeta} numberOfLines={1}>
                    Saved {receipt.created_at.slice(0, 10)}
                  </Text>
                </View>
                <FieldButton
                  label="DEL"
                  variant="danger"
                  onPress={() => handleDeletePhoto(receipt)}
                  style={styles.receiptDelBtn}
                />
              </View>
              );
            })}

            <FieldTextInput
              label="Part / Material Description"
              value={partDescription}
              onChangeText={setPartDescription}
              maxLength={MAX_LENGTHS.PART_DESCRIPTION}
              placeholder="e.g. Heavy Duty Alternator Belt"
              error={receiptErrors.description}
            />

            <FieldTextInput
              label="Supplier Cost ($)"
              value={receiptCostInput}
              onChangeText={setReceiptCostInput}
              maxLength={MAX_LENGTHS.RECEIPT_COST_INPUT}
              placeholder="e.g. 120.00"
              keyboardType="decimal-pad"
              sensitive
              error={receiptErrors.cost}
            />

            <FieldToggleRow
              label="Cost / Sell Price Tax Mode"
              description={
                receiptIsTaxInclusive
                  ? 'Entered price is Inc. GST (1/11th extracted)'
                  : 'Entered price is Ex. GST (+10% GST added)'
              }
              value={receiptIsTaxInclusive}
              onValueChange={setReceiptIsTaxInclusive}
              yesLabel="INC GST"
              noLabel="EX GST"
            />

            <Text style={styles.markupPrompt}>
              TAP MARKUP TO ADD BILLABLE PART LINE ITEM:
            </Text>
            <View style={styles.markupGrid}>
              {ALLOWED_MARKUP_PCTS.map((pct) => {
                const previewPrice =
                  parsedReceiptCostCents !== null && parsedReceiptCostCents > 0
                    ? formatCentsToDollars(
                        applyMarkupCents(parsedReceiptCostCents, pct)
                      )
                    : '';
                const label = previewPrice
                  ? `+${pct}%\n${previewPrice}`
                  : `+${pct}%`;

                return (
                  <FieldButton
                    key={pct}
                    label={label}
                    variant="primary"
                    loading={busyAction === `markup-${pct}`}
                    onPress={() => handleQuickMarkupPart(pct)}
                    style={styles.markupPctBtn}
                  />
                );
              })}
            </View>
          </View>

          {/* SECTION 5: BILLABLE LINE ITEMS & TOTALS */}
          <View style={styles.card}>
            <Text style={styles.sectionTitle}>
              5. BILLABLE ITEMS ({lineItems.length})
            </Text>
            {lineItems.length === 0 ? (
              <Text style={styles.helperNote}>
                No line items yet. Add parts from a receipt above.
              </Text>
            ) : (
              lineItems.map((item) => (
                <View key={item.id} style={styles.lineItemRow}>
                  <View style={styles.flex}>
                    <Text style={styles.lineItemDesc}>{item.description}</Text>
                    <Text style={styles.lineItemMeta}>
                      Qty {item.qty} × {formatCentsToDollars(item.unit_price_cents)}
                      {item.cost_price_cents !== null
                        ? ` (Cost ${formatCentsToDollars(item.cost_price_cents)})`
                        : ''}
                    </Text>
                  </View>
                  <FieldButton
                    label="REMOVE"
                    variant="danger"
                    onPress={() => handleDeleteLineItem(item.id)}
                    style={styles.lineDelBtn}
                  />
                </View>
              ))
            )}

            <View style={styles.totalsBox}>
              <View style={styles.totalRow}>
                <Text style={styles.totalLabel}>Subtotal</Text>
                <Text style={styles.totalValue}>
                  {formatCentsToDollars(totals.subtotal_cents)}
                </Text>
              </View>
              <View style={styles.totalRow}>
                <Text style={styles.totalLabel}>GST</Text>
                <Text style={styles.totalValue}>
                  {formatCentsToDollars(totals.gst_cents)}
                </Text>
              </View>
              <View style={[styles.totalRow, styles.grandTotalRow]}>
                <Text style={styles.grandTotalLabel}>
                  TOTAL ({totals.documentTitle})
                </Text>
                <Text style={styles.grandTotalValue}>
                  {formatCentsToDollars(totals.total_cents)}
                </Text>
              </View>
            </View>

            <FieldButton
              label="✍️ APPROVE QUOTE ON-GLASS (KIOSK)"
              variant="outline"
              onPress={() => handleOpenKiosk('approve_quote')}
              style={styles.builderLaunchBtn}
            />

            <FieldButton
              label="OPEN QUOTE / INVOICE BUILDER →"
              variant="primary"
              loading={busyAction === 'open-builder'}
              onPress={handleOpenBuilder}
              style={styles.builderLaunchBtn}
            />
          </View>
        </ScrollView>

        {/* Bottom Thumb-Zone Primary Action */}
        <View style={styles.bottomThumbZone}>
          <View style={styles.bottomActionRow}>
            <FieldButton
              label="QUOTE / INVOICE →"
              variant="outline"
              loading={busyAction === 'open-builder'}
              onPress={handleOpenBuilder}
              style={styles.flex}
            />
            <FieldButton
              label="SAVE & RADAR"
              variant="primary"
              loading={busyAction === 'save-job'}
              onPress={handleSaveJobAndReturn}
              style={styles.flex}
            />
          </View>
        </View>
      </KeyboardAvoidingView>

      <PhotoMarkupModal
        visible={markupTargetPhoto !== null}
        imageUri={
          markupTargetPhoto
            ? (resolveSandboxedMediaPath(
                markupTargetPhoto.file_path,
                expoPhotoSandboxRuntime.documentDirectory
              ) ?? markupTargetPhoto.file_path)
            : null
        }
        onCancel={() => setMarkupTargetPhoto(null)}
        onSaveFlattenedUri={handleSaveMarkup}
      />

      <SignatureKioskModal
        visible={kioskPurpose !== null}
        purpose={kioskPurpose ?? 'approve_quote'}
        businessName={profile?.name ?? ''}
        clientName={selectedClient?.name ?? (newClientName || 'Walk-In Customer')}
        referenceLabel={
          kioskPurpose === 'sign_timesheet'
            ? tradeMeta.rigger?.po_number
              ? `PO ${tradeMeta.rigger.po_number}`
              : 'SUPERVISOR TIMESHEET'
            : 'QUOTE APPROVAL'
        }
        summaryLabel={
          kioskPurpose === 'sign_timesheet'
            ? `Shift Total: ${formatCentsToDollars(
                calculateRiggerShiftBreakdown(
                  tradeMeta.rigger?.shift ?? createEmptyRiggerMeta().shift
                ).shift_total_cents
              )}`
            : `Quote Total: ${formatCentsToDollars(totals.total_cents)}`
        }
        initialSignerName={
          kioskPurpose === 'sign_timesheet'
            ? tradeMeta.rigger?.supervisor_name ?? ''
            : tradeMeta.quote_approval?.signer_name ?? selectedClient?.name ?? ''
        }
        biometricLockEnabled={Boolean(profile?.biometric_lock_enabled)}
        onCompleteSignature={handleCompleteKioskSignature}
        onExitKiosk={() => setKioskPurpose(null)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: FIELD_COLORS.bg,
  },
  flex: {
    flex: 1,
  },
  centerLoading: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  loadingLabel: {
    color: FIELD_COLORS.text,
    fontSize: 17,
    fontWeight: '700',
    marginTop: 14,
  },
  topHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: ERGONOMICS.SPACING_MD,
    paddingVertical: ERGONOMICS.SPACING_SM,
    borderBottomWidth: 1,
    borderBottomColor: FIELD_COLORS.border,
    gap: 12,
  },
  backButton: {
    minWidth: 112,
  },
  headerTitleWrap: {
    flex: 1,
  },
  headerTitle: {
    color: FIELD_COLORS.text,
    fontSize: 18,
    fontWeight: '900',
  },
  headerSub: {
    color: FIELD_COLORS.amber,
    fontSize: 14,
    fontWeight: '800',
    marginTop: 2,
  },
  statusRow: {
    flexDirection: 'row',
    paddingHorizontal: ERGONOMICS.SPACING_MD,
    paddingVertical: ERGONOMICS.SPACING_SM,
    gap: 6,
  },
  statusPill: {
    flex: 1,
    minHeight: ERGONOMICS.MIN_TAP_HEIGHT,
    backgroundColor: FIELD_COLORS.surface,
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.border,
    borderRadius: ERGONOMICS.RADIUS,
    alignItems: 'center',
    justifyContent: 'center',
  },
  statusPillSelected: {
    backgroundColor: FIELD_COLORS.amber,
    borderColor: FIELD_COLORS.amber,
  },
  statusPillText: {
    color: FIELD_COLORS.text,
    fontSize: 12,
    fontWeight: '900',
  },
  statusPillTextSelected: {
    color: FIELD_COLORS.blackText,
  },
  pressed: {
    opacity: 0.85,
  },
  errorBanner: {
    marginHorizontal: ERGONOMICS.SPACING_MD,
    marginBottom: ERGONOMICS.SPACING_XS,
    backgroundColor: '#2B0B0E',
    borderWidth: 2,
    borderColor: FIELD_COLORS.dangerRed,
    borderRadius: ERGONOMICS.RADIUS,
    padding: 12,
  },
  errorBannerText: {
    color: FIELD_COLORS.dangerRed,
    fontSize: 14,
    fontWeight: '800',
  },
  successBanner: {
    marginHorizontal: ERGONOMICS.SPACING_MD,
    marginBottom: ERGONOMICS.SPACING_XS,
    backgroundColor: '#052E16',
    borderWidth: 2,
    borderColor: FIELD_COLORS.successGreen,
    borderRadius: ERGONOMICS.RADIUS,
    padding: 12,
  },
  successBannerText: {
    color: FIELD_COLORS.successGreen,
    fontSize: 14,
    fontWeight: '800',
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    padding: ERGONOMICS.SPACING_MD,
    paddingBottom: 28,
  },
  card: {
    backgroundColor: FIELD_COLORS.surface,
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.border,
    borderRadius: ERGONOMICS.RADIUS,
    padding: ERGONOMICS.SPACING_MD,
    marginBottom: ERGONOMICS.SPACING_MD,
  },
  sectionTitle: {
    color: FIELD_COLORS.amber,
    fontSize: 15,
    fontWeight: '900',
    letterSpacing: 0.6,
    marginBottom: ERGONOMICS.SPACING_SM,
  },
  helperNote: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 13,
    fontWeight: '600',
    marginBottom: ERGONOMICS.SPACING_SM,
  },
  selectedClientBox: {
    backgroundColor: FIELD_COLORS.surfaceElevated,
    borderWidth: 1,
    borderColor: FIELD_COLORS.amber,
    borderRadius: ERGONOMICS.RADIUS,
    padding: 12,
    marginBottom: ERGONOMICS.SPACING_SM,
  },
  selectedClientName: {
    color: FIELD_COLORS.text,
    fontSize: 18,
    fontWeight: '900',
  },
  selectedClientMeta: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 14,
    fontWeight: '600',
    marginTop: 2,
  },
  modeRow: {
    flexDirection: 'row',
    gap: ERGONOMICS.SPACING_SM,
    marginBottom: ERGONOMICS.SPACING_MD,
  },
  halfBtn: {
    flex: 1,
  },
  clientPickRow: {
    minHeight: 60,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: FIELD_COLORS.surfaceElevated,
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.border,
    borderRadius: ERGONOMICS.RADIUS,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginBottom: ERGONOMICS.SPACING_XS,
    gap: 10,
  },
  clientPickRowSelected: {
    borderColor: FIELD_COLORS.amber,
  },
  clientPickName: {
    color: FIELD_COLORS.text,
    fontSize: 16,
    fontWeight: '800',
  },
  clientPickNameSelected: {
    color: FIELD_COLORS.amber,
  },
  clientPickMeta: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 13,
    fontWeight: '600',
    marginTop: 2,
  },
  clientPickMetaSelected: {
    color: FIELD_COLORS.text,
  },
  selectBadge: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 12,
    fontWeight: '900',
  },
  selectBadgeSelected: {
    color: FIELD_COLORS.amber,
  },
  photoCard: {
    backgroundColor: FIELD_COLORS.surfaceElevated,
    borderWidth: 1,
    borderColor: FIELD_COLORS.border,
    borderRadius: ERGONOMICS.RADIUS,
    padding: 10,
    marginBottom: ERGONOMICS.SPACING_SM,
  },
  photoPreview: {
    width: '100%',
    height: 220,
    borderRadius: 8,
    backgroundColor: FIELD_COLORS.bg,
    marginBottom: ERGONOMICS.SPACING_SM,
  },
  photoActionRow: {
    flexDirection: 'row',
    gap: ERGONOMICS.SPACING_SM,
    marginBottom: ERGONOMICS.SPACING_SM,
  },
  markupBtn: {
    flex: 1.5,
  },
  deleteBtn: {
    flex: 1,
  },
  receiptRow: {
    minHeight: 64,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: FIELD_COLORS.surfaceElevated,
    borderWidth: 1,
    borderColor: FIELD_COLORS.border,
    borderRadius: ERGONOMICS.RADIUS,
    padding: 8,
    marginBottom: ERGONOMICS.SPACING_SM,
    gap: 10,
  },
  receiptThumb: {
    width: 54,
    height: 54,
    borderRadius: 6,
    backgroundColor: FIELD_COLORS.bg,
  },
  receiptBadge: {
    color: FIELD_COLORS.amber,
    fontSize: 12,
    fontWeight: '900',
  },
  receiptMeta: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 13,
    fontWeight: '600',
    marginTop: 2,
  },
  receiptDelBtn: {
    minWidth: 72,
  },
  markupPrompt: {
    color: FIELD_COLORS.text,
    fontSize: 13,
    fontWeight: '900',
    letterSpacing: 0.4,
    marginBottom: ERGONOMICS.SPACING_XS,
  },
  markupGrid: {
    flexDirection: 'row',
    gap: ERGONOMICS.SPACING_XS,
  },
  markupPctBtn: {
    flex: 1,
    minHeight: 62,
    paddingHorizontal: 6,
  },
  lineItemRow: {
    minHeight: 60,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: FIELD_COLORS.surfaceElevated,
    borderWidth: 1,
    borderColor: FIELD_COLORS.border,
    borderRadius: ERGONOMICS.RADIUS,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginBottom: ERGONOMICS.SPACING_XS,
    gap: 10,
  },
  lineItemDesc: {
    color: FIELD_COLORS.text,
    fontSize: 16,
    fontWeight: '800',
  },
  lineItemMeta: {
    color: FIELD_COLORS.amber,
    fontSize: 14,
    fontWeight: '700',
    marginTop: 2,
  },
  lineDelBtn: {
    minWidth: 94,
  },
  totalsBox: {
    marginTop: ERGONOMICS.SPACING_SM,
    paddingTop: ERGONOMICS.SPACING_SM,
    borderTopWidth: 1,
    borderTopColor: FIELD_COLORS.border,
  },
  totalRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  totalLabel: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 15,
    fontWeight: '700',
  },
  totalValue: {
    color: FIELD_COLORS.text,
    fontSize: 15,
    fontWeight: '800',
  },
  grandTotalRow: {
    marginTop: 4,
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: FIELD_COLORS.border,
  },
  grandTotalLabel: {
    color: FIELD_COLORS.amber,
    fontSize: 17,
    fontWeight: '900',
  },
  grandTotalValue: {
    color: FIELD_COLORS.amber,
    fontSize: 20,
    fontWeight: '900',
  },
  builderLaunchBtn: {
    marginTop: 12,
  },
  bottomThumbZone: {
    paddingHorizontal: ERGONOMICS.SPACING_MD,
    paddingTop: ERGONOMICS.SPACING_SM,
    paddingBottom: ERGONOMICS.SPACING_MD,
    backgroundColor: FIELD_COLORS.bg,
    borderTopWidth: 1,
    borderTopColor: FIELD_COLORS.border,
  },
  bottomActionRow: {
    flexDirection: 'row',
    gap: 10,
  },
});
