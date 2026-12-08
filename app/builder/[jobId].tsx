import * as Crypto from 'expo-crypto';
import * as Linking from 'expo-linking';
import {
  useLocalSearchParams,
  useNavigation,
  useRouter,
} from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  KeyboardAvoidingView,
  Modal,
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
  SignatureKioskModal,
  type SignatureCompletedPayload,
} from '../../src/components';
import type {
  Client,
  DocumentRecord,
  Job,
  LineItem,
  LineItemType,
  Photo,
  QuickKit,
} from '../../src/db';
import {
  ATO_BUYER_IDENTITY_THRESHOLD_CENTS,
  buildShareDocumentMessage,
  buildSmsUrl,
  calculateDocumentTotals,
  calculateRiggerShiftBreakdown,
  canUseQuickKits,
  canUseTradePack,
  createEmptyRiggerMeta,
  evaluateMonthlyInvoiceAllowance,
  formatCentsToDollars,
  FREE_MONTHLY_ISSUED_INVOICE_LIMIT,
  getCalendarMonthBounds,
  getDefaultQuickKitsForTradePack,
  isBuyerIdentityMissing,
  isValidAustralianAbn,
  MAX_LENGTHS,
  parseDollarsToCents,
  parseJobTradeMeta,
  parseQuickKitItems,
  ProFeatureRequiredError,
  serializeJobTradeMeta,
  sumActiveCreditsForInvoice,
  validatePaymentAmountInput,
  type JobTradeMeta,
  type MonthlyInvoiceAllowance,
} from '../../src/domain';
import type { SignatureKioskPurpose } from '../../src/media/signatureSandbox';
import {
  expoPdfGeneratorRuntime,
  shareGeneratedPdf,
} from '../../src/pdf/expoPdfRuntime';
import { generateDocumentPdf } from '../../src/pdf/generator';
import { useDocketPad } from '../../src/state/DocketPadContext';
import { ERGONOMICS, FIELD_COLORS } from '../../src/theme/tokens';
import {
  addLineItemToJob,
  applyQuickKitToJob,
  AuditTrailViolationError,
  convertQuoteToInvoice,
  deleteJobLineItem,
  issueCreditNoteForInvoice,
  issueDocumentForJob,
  parseDocumentLinesSnapshot,
  recordDocumentPayment,
  saveQuickKitFromLineItems,
  setJobLineItemsTaxMode,
  updateJobLineItem,
  voidIssuedDocument,
} from '../../src/workflows/documentBuilderService';
import { FormValidationError } from '../../src/workflows/jobWorkspaceService';

const LINE_TYPE_OPTIONS: readonly {
  readonly key: LineItemType;
  readonly label: string;
}[] = [
  { key: 'labour', label: 'LABOUR' },
  { key: 'part', label: 'PARTS' },
  { key: 'callout', label: 'CALLOUT' },
  { key: 'allowance', label: 'ALLOWANCE' },
];

function centsToInputString(cents: number): string {
  const whole = Math.floor(cents / 100);
  const frac = String(cents % 100).padStart(2, '0');
  return `${whole}.${frac}`;
}

export default function QuoteInvoiceBuilderScreen(): React.JSX.Element {
  const router = useRouter();
  const navigation = useNavigation();
  const params = useLocalSearchParams<{ jobId?: string }>();
  const jobId = typeof params.jobId === 'string' ? params.jobId : '';

  const { isReady, executor, repositories, profile, entitlement, refreshProfile } =
    useDocketPad();

  const [job, setJob] = useState<Job | null>(null);
  const [client, setClient] = useState<Client | null>(null);
  const [lineItems, setLineItems] = useState<LineItem[]>([]);
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [documents, setDocuments] = useState<DocumentRecord[]>([]);
  const [savedKits, setSavedKits] = useState<QuickKit[]>([]);
  const [selectedDocId, setSelectedDocId] = useState<string | null>(null);
  const [kioskPurpose, setKioskPurpose] =
    useState<SignatureKioskPurpose | null>(null);

  // Live Ex-GST <-> Inc-GST toggle state
  const [isTaxInclusive, setIsTaxInclusive] = useState(true);

  // Add / Edit line item state
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [itemType, setItemType] = useState<LineItemType>('labour');
  const [itemDesc, setItemDesc] = useState('');
  const [itemQty, setItemQty] = useState('1');
  const [itemPrice, setItemPrice] = useState('');
  const [itemGstApplicable, setItemGstApplicable] = useState(true);
  const [itemErrors, setItemErrors] = useState<Record<string, string>>({});

  // Quick Kit modal state
  const [kitModalVisible, setKitModalVisible] = useState(false);
  const [newKitName, setNewKitName] = useState('');
  const [kitError, setKitError] = useState<string | null>(null);

  // Buyer ABN inline quick-fix state (for $1,000+ ATO warning banner)
  const [buyerAbnInput, setBuyerAbnInput] = useState('');
  const [buyerAbnError, setBuyerAbnError] = useState<string | null>(null);

  // Partial payment / deposit state
  const [paymentInput, setPaymentInput] = useState('');
  const [paymentError, setPaymentError] = useState<string | null>(null);

  // Audit-safe Void / Credit Note state
  const [auditPanel, setAuditPanel] = useState<'none' | 'void' | 'credit'>('none');
  const [auditReason, setAuditReason] = useState('');
  const [creditAmountInput, setCreditAmountInput] = useState('');
  const [auditError, setAuditError] = useState<string | null>(null);

  // Operational state
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);
  const [monthlyAllowance, setMonthlyAllowance] =
    useState<MonthlyInvoiceAllowance | null>(null);
  const [proPromptReason, setProPromptReason] = useState<string | null>(null);

  const actionLockRef = useRef(false);
  const hasLoadedOnceRef = useRef(false);

  const gstRegistered = Boolean(profile?.gst_registered);

  const loadBuilderData = useCallback(
    async (preferDocId?: string | null) => {
      if (!repositories || jobId.length === 0) {
        return;
      }
      if (!hasLoadedOnceRef.current) {
        setLoading(true);
      }
      setBannerError(null);
      try {
        const loadedJob = await repositories.jobs.getById(jobId);
        if (!loadedJob) {
          setBannerError('Job could not be found in encrypted database.');
          setLoading(false);
          return;
        }
        const nowIso = new Date().toISOString();
        const bounds = getCalendarMonthBounds(nowIso);
        const [
          loadedClient,
          loadedItems,
          loadedPhotos,
          loadedDocs,
          loadedKits,
          monthlyUsed,
        ] = await Promise.all([
          repositories.clients.getById(loadedJob.client_id),
          repositories.lineItems.listByJobId(loadedJob.id),
          repositories.photos.listByJobId(loadedJob.id),
          repositories.documents.listByJobId(loadedJob.id),
          repositories.quickKits.listAll(),
          repositories.documents.countIssuedInvoicesInRange(
            bounds.startIso,
            bounds.endExclusiveIso
          ),
        ]);

        setMonthlyAllowance(
          evaluateMonthlyInvoiceAllowance({
            entitlement,
            issuedInvoicesThisMonth: monthlyUsed,
            nowIso,
          })
        );

        setJob(loadedJob);
        setClient(loadedClient);
        setBuyerAbnInput(loadedClient?.abn ?? '');
        setLineItems(loadedItems);
        setPhotos(loadedPhotos);
        setDocuments(loadedDocs);
        setSavedKits(loadedKits);

        if (loadedItems.length > 0 && loadedItems[0]) {
          setIsTaxInclusive(loadedItems[0].is_tax_inclusive);
        }

        const nextSelected =
          preferDocId && loadedDocs.some((d) => d.id === preferDocId)
            ? preferDocId
            : loadedDocs.find((d) => d.status !== 'void')?.id ??
              loadedDocs[0]?.id ??
              null;
        setSelectedDocId(nextSelected);
        hasLoadedOnceRef.current = true;
      } catch (err) {
        setBannerError(
          err instanceof Error
            ? err.message
            : 'Unable to load Quote / Invoice Builder.'
        );
      } finally {
        setLoading(false);
      }
    },
    [repositories, jobId, entitlement]
  );

  useEffect(() => {
    if (isReady && repositories) {
      loadBuilderData();
    }
  }, [isReady, repositories, loadBuilderData]);

  // Disable back gestures & hardware back while customer holds device in Signature Kiosk Mode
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

  const parsedTradeMeta = useMemo<JobTradeMeta>(
    () => parseJobTradeMeta(job?.trade_meta_json),
    [job?.trade_meta_json]
  );

  const selectedDoc = useMemo(
    () => documents.find((d) => d.id === selectedDocId) ?? null,
    [documents, selectedDocId]
  );

  const activeQuote = useMemo(
    () =>
      documents.find((d) => d.doc_type === 'quote' && d.status !== 'void') ??
      null,
    [documents]
  );

  const activeInvoice = useMemo(
    () =>
      documents.find((d) => d.doc_type === 'invoice' && d.status !== 'void') ??
      null,
    [documents]
  );

  const activeUnpaidInvoice = useMemo(
    () =>
      documents.find((d) => {
        if (d.doc_type !== 'invoice' || d.status === 'void' || d.status === 'paid') {
          return false;
        }
        const credited = sumActiveCreditsForInvoice(documents, d.id);
        return d.total_cents - d.amount_paid_cents - credited > 0;
      }) ?? null,
    [documents]
  );

  const canConvertQuote =
    activeQuote !== null &&
    activeUnpaidInvoice === null &&
    !documents.some(
      (d) =>
        d.doc_type === 'invoice' &&
        d.status !== 'void' &&
        d.related_document_id === activeQuote.id
    );

  // Live totals from /src/domain/tax.ts
  const liveTotals = useMemo(
    () =>
      calculateDocumentTotals({
        lines: lineItems,
        gst_registered: gstRegistered,
        doc_type: job?.status === 'quoted' ? 'quote' : 'invoice',
        amount_paid_cents: 0,
        current_status: 'draft',
      }),
    [lineItems, gstRegistered, job?.status]
  );

  const selectedDocCreditedCents = useMemo(() => {
    if (!selectedDoc || selectedDoc.doc_type !== 'invoice') {
      return 0;
    }
    return sumActiveCreditsForInvoice(documents, selectedDoc.id);
  }, [selectedDoc, documents]);

  const selectedDocRequiresBuyerIdentity = useMemo(() => {
    if (!selectedDoc) {
      return false;
    }
    const hadGst =
      typeof selectedDoc.gst_registered === 'boolean'
        ? selectedDoc.gst_registered
        : selectedDoc.gst_cents > 0
          ? true
          : gstRegistered && selectedDoc.status === 'draft';
    return hadGst && selectedDoc.total_cents >= ATO_BUYER_IDENTITY_THRESHOLD_CENTS;
  }, [selectedDoc, gstRegistered]);

  const buyerIdentityWarning = useMemo(() => {
    const checkRequired =
      liveTotals.requiresBuyerIdentity || selectedDocRequiresBuyerIdentity;
    return isBuyerIdentityMissing(client, checkRequired);
  }, [client, liveTotals.requiresBuyerIdentity, selectedDocRequiresBuyerIdentity]);

  const defaultKits = useMemo(
    () => getDefaultQuickKitsForTradePack(profile?.trade_pack ?? 'general'),
    [profile?.trade_pack]
  );

  const allQuickKits = useMemo(
    () => [...savedKits, ...defaultKits],
    [savedKits, defaultKits]
  );

  const sharePreviewMessage = useMemo(() => {
    if (!selectedDoc) {
      return null;
    }
    const balanceDueCents = Math.max(
      0,
      selectedDoc.total_cents -
        selectedDoc.amount_paid_cents -
        selectedDocCreditedCents
    );
    const relatedDoc = selectedDoc.related_document_id
      ? documents.find((d) => d.id === selectedDoc.related_document_id) ?? null
      : null;

    return buildShareDocumentMessage({
      clientName: client?.name ?? 'there',
      docType: selectedDoc.doc_type,
      docNumber: selectedDoc.doc_number,
      totalCents: selectedDoc.total_cents,
      balanceDueCents,
      payId: profile?.payid ?? null,
      bsb: profile?.bsb ?? null,
      acc: profile?.acc ?? null,
      relatedDocNumber: relatedDoc?.doc_number ?? null,
    });
  }, [selectedDoc, selectedDocCreditedCents, documents, client?.name, profile]);

  const showSuccess = (msg: string) => {
    setBannerError(null);
    setBannerSuccess(msg);
  };

  const resetItemForm = () => {
    setEditingItemId(null);
    setItemType('labour');
    setItemDesc('');
    setItemQty('1');
    setItemPrice('');
    setItemGstApplicable(true);
    setItemErrors({});
  };

  const handleToggleTaxMode = async (nextInclusive: boolean) => {
    if (actionLockRef.current) {
      return;
    }
    setIsTaxInclusive(nextInclusive);
    if (!executor || !repositories || !job) {
      return;
    }
    actionLockRef.current = true;
    setBusyAction('tax-toggle');
    setBannerError(null);
    try {
      const updated = await setJobLineItemsTaxMode(executor, repositories, {
        jobId: job.id,
        isTaxInclusive: nextInclusive,
        nowIso: new Date().toISOString(),
      });
      setLineItems(updated);
      showSuccess(
        nextInclusive
          ? 'Switched to Inc-GST pricing (1/11th GST extracted).'
          : 'Switched to Ex-GST pricing (+10% GST added).'
      );
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : 'Unable to switch GST mode.'
      );
    } finally {
      actionLockRef.current = false;
      setBusyAction(null);
    }
  };

  const handleSaveLineItem = async () => {
    if (!executor || !repositories || !job || actionLockRef.current) {
      return;
    }
    actionLockRef.current = true;
    setBusyAction('save-item');
    setBannerError(null);
    setItemErrors({});
    try {
      const nowIso = new Date().toISOString();
      const input = {
        type: itemType,
        description: itemDesc,
        qtyInput: itemQty,
        unitPriceInput: itemPrice,
        is_tax_inclusive: isTaxInclusive,
        gst_applicable: gstRegistered ? itemGstApplicable : false,
      };

      if (editingItemId) {
        const updated = await updateJobLineItem(executor, repositories, {
          lineItemId: editingItemId,
          jobId: job.id,
          input,
          nowIso,
        });
        setLineItems((prev) =>
          prev.map((li) => (li.id === updated.id ? updated : li))
        );
        resetItemForm();
        showSuccess('Line item updated.');
      } else {
        const created = await addLineItemToJob(executor, repositories, {
          jobId: job.id,
          input,
          nowIso,
          generateId: () => Crypto.randomUUID(),
        });
        setLineItems((prev) => [...prev, created]);
        resetItemForm();
        showSuccess('Line item added.');
      }
    } catch (err) {
      if (err instanceof FormValidationError) {
        setItemErrors(err.fieldErrors);
      } else {
        setBannerError(
          err instanceof Error ? err.message : 'Unable to save line item.'
        );
      }
    } finally {
      actionLockRef.current = false;
      setBusyAction(null);
    }
  };

  const handleStartEditItem = (item: LineItem) => {
    setEditingItemId(item.id);
    setItemType(item.type);
    setItemDesc(item.description);
    setItemQty(String(item.qty));
    setItemPrice(centsToInputString(item.unit_price_cents));
    setItemGstApplicable(item.gst_applicable);
    setItemErrors({});
  };

  const handleDeleteItem = async (lineItemId: string) => {
    if (!executor || !repositories || !job || actionLockRef.current) {
      return;
    }
    actionLockRef.current = true;
    setBusyAction(`del-${lineItemId}`);
    setBannerError(null);
    try {
      await deleteJobLineItem(executor, repositories, {
        lineItemId,
        jobId: job.id,
        nowIso: new Date().toISOString(),
      });
      setLineItems((prev) => prev.filter((i) => i.id !== lineItemId));
      if (editingItemId === lineItemId) {
        resetItemForm();
      }
      showSuccess('Line item removed.');
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : 'Unable to delete line item.'
      );
    } finally {
      actionLockRef.current = false;
      setBusyAction(null);
    }
  };

  const handleApplyQuickKit = async (kit: QuickKit) => {
    if (!canUseQuickKits(entitlement)) {
      setKitModalVisible(false);
      setProPromptReason(
        'Quick Kits are included in DocketPad Pro (one-time unlock, no subscriptions).'
      );
      return;
    }
    if (!executor || !repositories || !job || actionLockRef.current) {
      return;
    }
    actionLockRef.current = true;
    setBusyAction(`kit-${kit.id}`);
    setBannerError(null);
    setKitError(null);
    try {
      const added = await applyQuickKitToJob(executor, repositories, {
        jobId: job.id,
        kit,
        isTaxInclusive,
        gstRegistered,
        nowIso: new Date().toISOString(),
        generateId: () => Crypto.randomUUID(),
      });
      setLineItems((prev) => [...prev, ...added]);
      setKitModalVisible(false);
      showSuccess(`Added Quick Kit "${kit.name}" (${added.length} items).`);
    } catch (err) {
      setKitError(
        err instanceof Error ? err.message : 'Unable to apply Quick Kit.'
      );
    } finally {
      actionLockRef.current = false;
      setBusyAction(null);
    }
  };

  const handleSaveCustomKit = async () => {
    if (!canUseQuickKits(entitlement)) {
      setKitModalVisible(false);
      setProPromptReason(
        'Saving custom Quick Kits is included in DocketPad Pro (one-time unlock, no subscriptions).'
      );
      return;
    }
    if (!repositories || actionLockRef.current) {
      return;
    }
    actionLockRef.current = true;
    setBusyAction('save-kit');
    setKitError(null);
    try {
      const created = await saveQuickKitFromLineItems(repositories, {
        name: newKitName,
        items: lineItems,
        generateId: () => Crypto.randomUUID(),
      });
      setSavedKits((prev) => [created, ...prev]);
      setNewKitName('');
      showSuccess(`Saved Quick Kit "${created.name}".`);
    } catch (err) {
      setKitError(
        err instanceof Error ? err.message : 'Unable to save Quick Kit.'
      );
    } finally {
      actionLockRef.current = false;
      setBusyAction(null);
    }
  };

  const handleSaveBuyerAbn = async () => {
    if (!repositories || !client || actionLockRef.current) {
      return;
    }
    setBuyerAbnError(null);
    const cleaned = buyerAbnInput.replace(/[\s-]/g, '').trim();
    if (!isValidAustralianAbn(cleaned)) {
      setBuyerAbnError('Enter a valid 11-digit Buyer ABN (ATO checksum failed).');
      return;
    }
    actionLockRef.current = true;
    setBusyAction('buyer-abn');
    try {
      await repositories.clients.update(client.id, { abn: cleaned });
      setClient({ ...client, abn: cleaned });
      setBuyerAbnInput(cleaned);
      showSuccess('Buyer ABN saved for ATO $1,000+ Tax Invoice compliance.');
    } catch (err) {
      setBuyerAbnError(
        err instanceof Error ? err.message : 'Unable to save Buyer ABN.'
      );
    } finally {
      actionLockRef.current = false;
      setBusyAction(null);
    }
  };

  const handleIssueDocument = async (docType: 'quote' | 'invoice') => {
    if (!executor || !repositories || !job || actionLockRef.current) {
      return;
    }
    actionLockRef.current = true;
    setBusyAction(`issue-${docType}`);
    setBannerError(null);
    setProPromptReason(null);
    try {
      const result = await issueDocumentForJob(executor, repositories, {
        jobId: job.id,
        docType,
        signaturePath:
          docType === 'quote'
            ? parsedTradeMeta.quote_approval?.signature_path ?? null
            : null,
        nowIso: new Date().toISOString(),
        generateId: () => Crypto.randomUUID(),
        entitlement,
      });
      await refreshProfile();
      await loadBuilderData(result.document.id);
      showSuccess(`Issued ${result.document.doc_number}.`);
    } catch (err) {
      if (err instanceof ProFeatureRequiredError) {
        setProPromptReason(err.message);
      } else {
        setBannerError(
          err instanceof Error ? err.message : `Unable to issue ${docType}.`
        );
      }
    } finally {
      actionLockRef.current = false;
      setBusyAction(null);
    }
  };

  const handleConvertQuoteToInvoice = async () => {
    if (!executor || !repositories || !activeQuote || actionLockRef.current) {
      return;
    }
    actionLockRef.current = true;
    setBusyAction('convert-quote');
    setBannerError(null);
    setProPromptReason(null);
    try {
      const result = await convertQuoteToInvoice(executor, repositories, {
        quoteId: activeQuote.id,
        signaturePath:
          activeQuote.signature_path ??
          parsedTradeMeta.quote_approval?.signature_path ??
          null,
        nowIso: new Date().toISOString(),
        generateId: () => Crypto.randomUUID(),
        entitlement,
      });
      await refreshProfile();
      await loadBuilderData(result.invoice.id);
      showSuccess(
        `Converted ${activeQuote.doc_number} -> ${result.invoice.doc_number}.`
      );
    } catch (err) {
      if (err instanceof ProFeatureRequiredError) {
        setProPromptReason(err.message);
      } else {
        setBannerError(
          err instanceof Error
            ? err.message
            : 'Unable to convert quote to invoice.'
        );
      }
    } finally {
      actionLockRef.current = false;
      setBusyAction(null);
    }
  };

  const handleRecordPayment = async (payFullBalance: boolean) => {
    if (!executor || !repositories || !selectedDoc || actionLockRef.current) {
      return;
    }
    setPaymentError(null);
    setBannerError(null);

    const remainingCents = Math.max(
      0,
      selectedDoc.total_cents -
        selectedDoc.amount_paid_cents -
        selectedDocCreditedCents
    );
    if (remainingCents <= 0) {
      setPaymentError('This invoice is already paid in full.');
      return;
    }

    let paymentCents = remainingCents;
    if (!payFullBalance) {
      const validation = validatePaymentAmountInput(
        paymentInput,
        remainingCents
      );
      if (!validation.ok) {
        setPaymentError(
          validation.errors.amount ?? 'Enter a valid payment amount.'
        );
        return;
      }
      paymentCents = validation.value;
    }

    actionLockRef.current = true;
    setBusyAction('payment');
    try {
      const updated = await recordDocumentPayment(executor, repositories, {
        documentId: selectedDoc.id,
        paymentCents,
        nowIso: new Date().toISOString(),
      });
      setPaymentInput('');
      await loadBuilderData(updated.id);
      showSuccess(
        updated.status === 'paid'
          ? `${updated.doc_number} marked PAID IN FULL.`
          : `Recorded ${formatCentsToDollars(paymentCents)} payment on ${updated.doc_number}.`
      );
    } catch (err) {
      setPaymentError(
        err instanceof Error ? err.message : 'Unable to record payment.'
      );
    } finally {
      actionLockRef.current = false;
      setBusyAction(null);
    }
  };

  const handleVoidSelectedDoc = async () => {
    if (!executor || !repositories || !selectedDoc || actionLockRef.current) {
      return;
    }
    actionLockRef.current = true;
    setAuditError(null);
    setBusyAction('void-doc');
    try {
      const voided = await voidIssuedDocument(executor, repositories, {
        documentId: selectedDoc.id,
        reason: auditReason,
        nowIso: new Date().toISOString(),
      });
      setAuditPanel('none');
      setAuditReason('');
      await loadBuilderData(voided.id);
      showSuccess(
        `${voided.doc_number} voided (preserved in ATO audit trail).`
      );
    } catch (err) {
      if (err instanceof FormValidationError || err instanceof AuditTrailViolationError) {
        setAuditError(err.message);
      } else {
        setAuditError(
          err instanceof Error ? err.message : 'Unable to void document.'
        );
      }
    } finally {
      actionLockRef.current = false;
      setBusyAction(null);
    }
  };

  const handleIssueCreditNote = async () => {
    if (!executor || !repositories || !selectedDoc || actionLockRef.current) {
      return;
    }
    setAuditError(null);

    let creditAmountCents: number | undefined;
    const trimmedAmt = creditAmountInput.trim();
    if (trimmedAmt.length > 0) {
      const parsed = parseDollarsToCents(trimmedAmt);
      if (parsed === null || parsed <= 0) {
        setAuditError('Enter a valid credit amount greater than $0.00, or leave blank for full credit.');
        return;
      }
      creditAmountCents = parsed;
    }

    actionLockRef.current = true;
    setBusyAction('credit-note');
    try {
      const result = await issueCreditNoteForInvoice(executor, repositories, {
        invoiceId: selectedDoc.id,
        reason: auditReason,
        creditAmountCents,
        nowIso: new Date().toISOString(),
        generateId: () => Crypto.randomUUID(),
      });
      setAuditPanel('none');
      setAuditReason('');
      setCreditAmountInput('');
      await refreshProfile();
      await loadBuilderData(result.creditNote.id);
      showSuccess(
        `Issued Credit Note ${result.creditNote.doc_number} linked to ${selectedDoc.doc_number}.`
      );
    } catch (err) {
      if (err instanceof FormValidationError || err instanceof AuditTrailViolationError) {
        setAuditError(err.message);
      } else {
        setAuditError(
          err instanceof Error ? err.message : 'Unable to issue credit note.'
        );
      }
    } finally {
      actionLockRef.current = false;
      setBusyAction(null);
    }
  };

  const handleExportAndSharePdf = async () => {
    if (!profile || !job || !selectedDoc || actionLockRef.current) {
      return;
    }
    actionLockRef.current = true;
    setBusyAction('export-pdf');
    setBannerError(null);
    try {
      const relatedDoc = selectedDoc.related_document_id
        ? documents.find((d) => d.id === selectedDoc.related_document_id) ??
          null
        : null;
      const linesForPdf = parseDocumentLinesSnapshot(selectedDoc, lineItems);

      const generated = await generateDocumentPdf(
        {
          profile,
          client,
          document: selectedDoc,
          lines: [...linesForPdf],
          notes: job.notes,
          photos,
          tradeMetaJson: job.trade_meta_json,
          relatedDocNumber: relatedDoc?.doc_number ?? null,
          creditedCents: selectedDocCreditedCents,
          generatedAtIso: new Date().toISOString(),
          isPro: entitlement.isPro,
        },
        expoPdfGeneratorRuntime
      );

      await shareGeneratedPdf(
        generated.fileUri,
        `Share ${selectedDoc.doc_number}`
      );
      showSuccess(
        `Exported ${selectedDoc.doc_number} A4 PDF (${generated.approvedPhotoCount} photo${generated.approvedPhotoCount === 1 ? '' : 's'} attached).`
      );
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : 'Unable to export or share PDF.'
      );
    } finally {
      actionLockRef.current = false;
      setBusyAction(null);
    }
  };

  const handleCompleteKioskSignature = async (
    payload: SignatureCompletedPayload
  ) => {
    if (!repositories || !job) {
      throw new Error('Encrypted database is not ready.');
    }

    if (kioskPurpose === 'sign_timesheet') {
      const baseRigger = parsedTradeMeta.rigger ?? createEmptyRiggerMeta();
      const nextMeta: JobTradeMeta = {
        ...parsedTradeMeta,
        rigger: {
          ...baseRigger,
          include_timesheet_page: true,
          supervisor_name: payload.signerName || baseRigger.supervisor_name,
          supervisor_signature_path: payload.signaturePath,
          supervisor_signed_at: payload.signedAtIso,
        },
      };
      const serialized = serializeJobTradeMeta(nextMeta);
      await repositories.jobs.update(job.id, {
        trade_meta_json: serialized,
        updated_at: payload.signedAtIso,
      });
      await loadBuilderData(selectedDoc?.id ?? null);
      return;
    }

    const nextMeta: JobTradeMeta = {
      ...parsedTradeMeta,
      quote_approval: {
        signer_name: payload.signerName,
        signature_path: payload.signaturePath,
        signed_at: payload.signedAtIso,
      },
    };
    const serialized = serializeJobTradeMeta(nextMeta);
    await repositories.jobs.update(job.id, {
      trade_meta_json: serialized,
      updated_at: payload.signedAtIso,
    });

    const targetDoc =
      selectedDoc &&
      selectedDoc.doc_type === 'quote' &&
      selectedDoc.status !== 'void'
        ? selectedDoc
        : activeQuote;
    if (targetDoc) {
      await repositories.documents.update(targetDoc.id, {
        signature_path: payload.signaturePath,
      });
    }
    await loadBuilderData(targetDoc?.id ?? selectedDoc?.id ?? null);
  };

  const handleOpenSmsHandoff = async () => {
    if (!sharePreviewMessage) {
      return;
    }
    setBannerError(null);
    try {
      const url = buildSmsUrl(client?.phone, sharePreviewMessage, Platform.OS);
      await Linking.openURL(url);
    } catch (err) {
      setBannerError(
        err instanceof Error
          ? err.message
          : 'Unable to open SMS app on this device.'
      );
    }
  };

  if (loading) {
    return (
      <SafeAreaView style={styles.root}>
        <View style={styles.centerLoading}>
          <ActivityIndicator size="large" color={FIELD_COLORS.amber} />
          <Text style={styles.loadingLabel}>Loading Quote &amp; Invoice Builder...</Text>
        </View>
      </SafeAreaView>
    );
  }

  const headerDoc = selectedDoc;
  const headerTotalCents = headerDoc
    ? headerDoc.total_cents
    : liveTotals.total_cents;
  const headerTitle = headerDoc
    ? `${headerDoc.doc_number}`
    : liveTotals.documentTitle;

  const selectedBalanceDueCents = selectedDoc
    ? Math.max(
        0,
        selectedDoc.total_cents -
          selectedDoc.amount_paid_cents -
          selectedDocCreditedCents
      )
    : 0;

  return (
    <SafeAreaView style={styles.root}>
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        {/* Top Navigation Header */}
        <View style={styles.topHeader}>
          <FieldButton
            label="← JOB"
            variant="secondary"
            onPress={() => {
              if (router.canGoBack()) {
                router.back();
              } else {
                router.replace({
                  pathname: '/job/[id]',
                  params: { id: jobId },
                });
              }
            }}
            style={styles.backButton}
          />
          <View style={styles.headerTitleWrap}>
            <Text style={styles.headerTitle} numberOfLines={1}>
              {client?.name ?? 'QUOTE / INVOICE BUILDER'}
            </Text>
            <Text style={styles.headerSub}>
              {headerTitle} • {formatCentsToDollars(headerTotalCents)}
            </Text>
          </View>
        </View>

        {/* Live Top Toggle: Ex-GST <-> Inc-GST */}
        <View style={styles.taxBar}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: !isTaxInclusive }}
            disabled={busyAction === 'tax-toggle'}
            onPress={() => handleToggleTaxMode(false)}
            style={({ pressed }) => [
              styles.taxToggleBtn,
              !isTaxInclusive && styles.taxToggleBtnSelected,
              pressed && styles.pressed,
            ]}
          >
            <Text
              style={[
                styles.taxToggleText,
                !isTaxInclusive && styles.taxToggleTextSelected,
              ]}
            >
              EX-GST (+10%)
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: isTaxInclusive }}
            disabled={busyAction === 'tax-toggle'}
            onPress={() => handleToggleTaxMode(true)}
            style={({ pressed }) => [
              styles.taxToggleBtn,
              isTaxInclusive && styles.taxToggleBtnSelected,
              pressed && styles.pressed,
            ]}
          >
            <Text
              style={[
                styles.taxToggleText,
                isTaxInclusive && styles.taxToggleTextSelected,
              ]}
            >
              INC-GST (1/11th)
            </Text>
          </Pressable>
        </View>

        {!gstRegistered ? (
          <View style={styles.infoBanner}>
            <Text style={styles.infoBannerText}>
              Not GST Registered — GST is $0.00 and invoices are titled INVOICE (never TAX INVOICE).
            </Text>
          </View>
        ) : null}

        {buyerIdentityWarning ? (
          <View style={styles.atoWarningBanner}>
            <Text style={styles.atoWarningTitle}>
              ATO $1,000+ TAX INVOICE COMPLIANCE WARNING
            </Text>
            <Text style={styles.atoWarningBody}>
              Invoices of $1,000+ inc. GST require Buyer Name and ABN. Add your client&apos;s 11-digit ABN below before issuing.
            </Text>
            {client ? (
              <View style={styles.atoInlineFix}>
                <FieldTextInput
                  label="Buyer ABN (11 digits)"
                  value={buyerAbnInput}
                  onChangeText={setBuyerAbnInput}
                  maxLength={MAX_LENGTHS.CLIENT_ABN_INPUT}
                  placeholder="51 824 753 556"
                  keyboardType="number-pad"
                  sensitive
                  error={buyerAbnError ?? undefined}
                />
                <FieldButton
                  label="SAVE BUYER ABN"
                  variant="primary"
                  loading={busyAction === 'buyer-abn'}
                  onPress={handleSaveBuyerAbn}
                />
              </View>
            ) : null}
          </View>
        ) : null}

        {bannerError ? (
          <View style={styles.errorBanner}>
            <Text style={styles.errorBannerText}>{bannerError}</Text>
          </View>
        ) : null}
        {proPromptReason ? (
          <View style={styles.atoWarningBanner}>
            <Text style={styles.atoWarningTitle}>
              DOCKETPAD PRO FEATURE (ONE-TIME UNLOCK)
            </Text>
            <Text style={styles.atoWarningBody}>{proPromptReason}</Text>
            <FieldButton
              label="VIEW PRO UNLOCK IN SETTINGS"
              variant="primary"
              onPress={() => router.push('/settings')}
            />
          </View>
        ) : null}
        {!entitlement.isPro && monthlyAllowance ? (
          <View style={styles.infoBanner}>
            <Text style={styles.infoBannerText}>
              Free Tier: {monthlyAllowance.usedCount}/
              {FREE_MONTHLY_ISSUED_INVOICE_LIMIT} invoices issued this month • Unlimited jobs, quotes &amp; existing PDF exports.
            </Text>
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
          {/* SECTION 1: LINE ITEMS + QUICK KIT PICKER */}
          <View style={styles.card}>
            <View style={styles.sectionHeaderRow}>
              <Text style={styles.sectionTitle}>
                1. LINE ITEMS ({lineItems.length})
              </Text>
              <FieldButton
                label={canUseQuickKits(entitlement) ? '+ QUICK KIT' : '🔒 QUICK KIT (PRO)'}
                variant="outline"
                onPress={() => {
                  if (!canUseQuickKits(entitlement)) {
                    setProPromptReason(
                      'Quick Kits (1-tap parts & labour bundles) are included in DocketPad Pro — one-time purchase, no subscriptions.'
                    );
                    return;
                  }
                  setKitError(null);
                  setKitModalVisible(true);
                }}
                style={styles.quickKitTriggerBtn}
              />
            </View>

            {lineItems.length === 0 ? (
              <Text style={styles.helperNote}>
                No line items yet. Add Labour, Parts, Callout, or Allowance below, or tap + QUICK KIT.
              </Text>
            ) : (
              lineItems.map((item, idx) => {
                const lineCalc = liveTotals.lines[idx];
                const lineTotal = lineCalc ? lineCalc.total_cents : 0;
                return (
                  <View key={item.id} style={styles.lineItemCard}>
                    <View style={styles.lineItemTop}>
                      <View style={styles.typeBadge}>
                        <Text style={styles.typeBadgeText}>
                          {item.type.toUpperCase()}
                        </Text>
                      </View>
                      <Text style={styles.lineTotalAmount}>
                        {formatCentsToDollars(lineTotal)}
                      </Text>
                    </View>
                    <Text style={styles.lineDesc}>{item.description}</Text>
                    <Text style={styles.lineMeta}>
                      Qty {item.qty} × {formatCentsToDollars(item.unit_price_cents)} •{' '}
                      {item.is_tax_inclusive ? 'Inc-GST' : 'Ex-GST'} •{' '}
                      {gstRegistered && item.gst_applicable
                        ? 'GST 10%'
                        : 'GST Free'}
                    </Text>
                    <View style={styles.lineActionRow}>
                      <FieldButton
                        label="EDIT"
                        variant="secondary"
                        onPress={() => handleStartEditItem(item)}
                        style={styles.lineHalfBtn}
                      />
                      <FieldButton
                        label="DELETE"
                        variant="danger"
                        loading={busyAction === `del-${item.id}`}
                        onPress={() => handleDeleteItem(item.id)}
                        style={styles.lineHalfBtn}
                      />
                    </View>
                  </View>
                );
              })
            )}

            {/* Add / Edit Line Item Form */}
            <View style={styles.editorBox}>
              <Text style={styles.editorHeading}>
                {editingItemId ? 'EDIT LINE ITEM' : '+ ADD LINE ITEM'}
              </Text>

              <View style={styles.typeGrid}>
                {LINE_TYPE_OPTIONS.map((opt) => {
                  const selected = itemType === opt.key;
                  return (
                    <Pressable
                      key={opt.key}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => setItemType(opt.key)}
                      style={({ pressed }) => [
                        styles.typePill,
                        selected && styles.typePillSelected,
                        pressed && styles.pressed,
                      ]}
                    >
                      <Text
                        style={[
                          styles.typePillText,
                          selected && styles.typePillTextSelected,
                        ]}
                      >
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <FieldTextInput
                label="Description *"
                value={itemDesc}
                onChangeText={setItemDesc}
                maxLength={MAX_LENGTHS.LINE_ITEM_DESCRIPTION}
                placeholder="e.g. Emergency Switchboard Fault Trace"
                error={itemErrors.description}
              />

              <View style={styles.twoColRow}>
                <FieldTextInput
                  label="Qty *"
                  value={itemQty}
                  onChangeText={setItemQty}
                  maxLength={MAX_LENGTHS.LINE_ITEM_QTY_INPUT}
                  placeholder="1"
                  keyboardType="decimal-pad"
                  error={itemErrors.qty}
                  containerStyle={styles.halfCol}
                />
                <FieldTextInput
                  label={`Unit Price ($ ${isTaxInclusive ? 'Inc' : 'Ex'}) *`}
                  value={itemPrice}
                  onChangeText={setItemPrice}
                  maxLength={MAX_LENGTHS.LINE_ITEM_PRICE_INPUT}
                  placeholder="120.00"
                  keyboardType="decimal-pad"
                  sensitive
                  error={itemErrors.unitPrice}
                  containerStyle={styles.halfCol}
                />
              </View>

              {gstRegistered ? (
                <FieldToggleRow
                  label="GST Applicable (10%)"
                  description="Turn OFF only for GST-free disbursements"
                  value={itemGstApplicable}
                  onValueChange={setItemGstApplicable}
                  yesLabel="10% GST"
                  noLabel="FREE"
                />
              ) : null}

              <View style={styles.modeRow}>
                <FieldButton
                  label={editingItemId ? 'SAVE LINE ITEM' : 'ADD LINE ITEM'}
                  variant="primary"
                  loading={busyAction === 'save-item'}
                  onPress={handleSaveLineItem}
                  style={styles.flex}
                />
                {editingItemId ? (
                  <FieldButton
                    label="CANCEL"
                    variant="secondary"
                    onPress={resetItemForm}
                    style={styles.cancelEditBtn}
                  />
                ) : null}
              </View>
            </View>
          </View>

          {/* SECTION 2: LIVE TOTALS & QUOTE / INVOICE ACTIONS */}
          <View style={styles.card}>
            <Text style={styles.sectionTitle}>2. QUOTE &amp; INVOICE TOTALS</Text>

            <View style={styles.totalsBox}>
              <View style={styles.totalRow}>
                <Text style={styles.totalLabel}>
                  Subtotal {gstRegistered ? '(Ex-GST)' : ''}
                </Text>
                <Text style={styles.totalValue}>
                  {formatCentsToDollars(liveTotals.subtotal_cents)}
                </Text>
              </View>
              <View style={styles.totalRow}>
                <Text style={styles.totalLabel}>
                  {gstRegistered ? 'GST (10%)' : 'GST (Not Registered)'}
                </Text>
                <Text style={styles.totalValue}>
                  {formatCentsToDollars(liveTotals.gst_cents)}
                </Text>
              </View>
              <View style={[styles.totalRow, styles.grandTotalRow]}>
                <Text style={styles.grandTotalLabel}>
                  TOTAL ({liveTotals.documentTitle})
                </Text>
                <Text style={styles.grandTotalValue}>
                  {formatCentsToDollars(liveTotals.total_cents)}
                </Text>
              </View>
            </View>

            {canConvertQuote && activeQuote ? (
              <FieldButton
                label={`1-TAP CONVERT ${activeQuote.doc_number} TO INVOICE`}
                variant="primary"
                size="large"
                loading={busyAction === 'convert-quote'}
                onPress={handleConvertQuoteToInvoice}
                style={styles.convertBtn}
              />
            ) : null}

            <View style={styles.modeRow}>
              <FieldButton
                label="ISSUE QUOTE"
                variant="secondary"
                loading={busyAction === 'issue-quote'}
                disabled={
                  lineItems.length === 0 ||
                  activeQuote !== null ||
                  activeInvoice !== null
                }
                onPress={() => handleIssueDocument('quote')}
                style={styles.flex}
              />
              <FieldButton
                label={
                  activeInvoice
                    ? `ACTIVE: ${activeInvoice.doc_number}`
                    : 'ISSUE INVOICE'
                }
                variant={canConvertQuote ? 'outline' : 'primary'}
                loading={busyAction === 'issue-invoice'}
                disabled={lineItems.length === 0 || activeInvoice !== null}
                onPress={() => handleIssueDocument('invoice')}
                style={styles.flex}
              />
            </View>

            <View style={styles.kioskButtonStack}>
              <FieldButton
                label="✍️ APPROVE QUOTE ON-GLASS (LOCKED KIOSK)"
                variant="outline"
                disabled={lineItems.length === 0 && !selectedDoc}
                onPress={() => setKioskPurpose('approve_quote')}
              />
              {profile?.trade_pack === 'rigger' &&
              canUseTradePack(entitlement, 'rigger') ? (
                <FieldButton
                  label="✍️ SIGN SUPERVISOR TIMESHEET (LOCKED KIOSK)"
                  variant="outline"
                  onPress={() => setKioskPurpose('sign_timesheet')}
                />
              ) : null}
            </View>
          </View>

          {/* SECTION 3: ISSUED DOCUMENT, DEPOSITS & AUDIT-SAFE VOID / CREDIT NOTE */}
          {selectedDoc ? (
            <View style={styles.card}>
              <Text style={styles.sectionTitle}>
                3. ACTIVE DOCUMENT ({selectedDoc.doc_number})
              </Text>

              <View style={styles.docSummaryBox}>
                <View style={styles.docSummaryHeader}>
                  <Text style={styles.docNumHeading}>
                    {selectedDoc.doc_number} •{' '}
                    {selectedDoc.doc_type.replace('_', ' ').toUpperCase()}
                  </Text>
                  <View
                    style={[
                      styles.docStatusBadge,
                      selectedDoc.status === 'void' && styles.docBadgeVoid,
                      selectedDoc.status === 'paid' && styles.docBadgePaid,
                    ]}
                  >
                    <Text
                      style={[
                        styles.docStatusBadgeText,
                        selectedDoc.status === 'void' && styles.docBadgeTextLight,
                      ]}
                    >
                      {selectedDoc.status.toUpperCase()}
                    </Text>
                  </View>
                </View>

                <View style={styles.totalRow}>
                  <Text style={styles.totalLabel}>Document Total</Text>
                  <Text style={styles.totalValue}>
                    {formatCentsToDollars(selectedDoc.total_cents)}
                  </Text>
                </View>
                {selectedDoc.doc_type === 'invoice' ? (
                  <>
                    <View style={styles.totalRow}>
                      <Text style={styles.totalLabel}>Amount Paid</Text>
                      <Text style={styles.totalValue}>
                        {formatCentsToDollars(selectedDoc.amount_paid_cents)}
                      </Text>
                    </View>
                    {selectedDocCreditedCents > 0 ? (
                      <View style={styles.totalRow}>
                        <Text style={styles.totalLabel}>Credited</Text>
                        <Text style={styles.totalValue}>
                          -{formatCentsToDollars(selectedDocCreditedCents)}
                        </Text>
                      </View>
                    ) : null}
                    <View style={[styles.totalRow, styles.grandTotalRow]}>
                      <Text style={styles.grandTotalLabel}>BALANCE DUE</Text>
                      <Text style={styles.grandTotalValue}>
                        {formatCentsToDollars(selectedBalanceDueCents)}
                      </Text>
                    </View>
                  </>
                ) : null}

                {selectedDoc.void_reason ? (
                  <Text style={styles.auditNoteText}>
                    Audit Note: {selectedDoc.void_reason}
                  </Text>
                ) : null}
              </View>

              {/* Deposits / Partial Payments */}
              {selectedDoc.doc_type === 'invoice' &&
              selectedDoc.status !== 'void' &&
              selectedBalanceDueCents > 0 ? (
                <View style={styles.paymentBox}>
                  <Text style={styles.subHeading}>
                    DEPOSITS &amp; PARTIAL PAYMENTS
                  </Text>
                  <FieldTextInput
                    label="Deposit / Payment Amount ($)"
                    value={paymentInput}
                    onChangeText={setPaymentInput}
                    maxLength={MAX_LENGTHS.PAYMENT_AMOUNT_INPUT}
                    placeholder={centsToInputString(
                      Math.round(selectedBalanceDueCents / 2)
                    )}
                    keyboardType="decimal-pad"
                    sensitive
                    error={paymentError ?? undefined}
                  />
                  <View style={styles.modeRow}>
                    <FieldButton
                      label="RECORD DEPOSIT"
                      variant="secondary"
                      loading={busyAction === 'payment'}
                      onPress={() => handleRecordPayment(false)}
                      style={styles.flex}
                    />
                    <FieldButton
                      label="MARK PAID IN FULL"
                      variant="primary"
                      loading={busyAction === 'payment'}
                      onPress={() => handleRecordPayment(true)}
                      style={styles.flex}
                    />
                  </View>
                </View>
              ) : null}

              {/* PDF Export & Share Handoff */}
              <View style={styles.shareBox}>
                <Text style={styles.subHeading}>
                  OFFLINE A4 PDF &amp; SHARE HANDOFF
                </Text>
                <FieldButton
                  label={`EXPORT & SHARE ${selectedDoc.doc_number} A4 PDF`}
                  variant="primary"
                  size="large"
                  loading={busyAction === 'export-pdf'}
                  onPress={handleExportAndSharePdf}
                />

                {sharePreviewMessage ? (
                  <View style={styles.smsPreviewBox}>
                    <Text style={styles.smsPreviewLabel}>
                      PRE-FILLED SMS / WHATSAPP MESSAGE:
                    </Text>
                    <Text style={styles.smsPreviewText}>
                      {sharePreviewMessage}
                    </Text>
                    <FieldButton
                      label="OPEN PRE-FILLED SMS"
                      variant="outline"
                      onPress={handleOpenSmsHandoff}
                      style={styles.smsBtn}
                    />
                  </View>
                ) : null}
              </View>

              {/* Audit-Safe Void / Credit Note (never silently delete issued invoices) */}
              {selectedDoc.status !== 'void' &&
              selectedDoc.doc_type !== 'credit_note' ? (
                <View style={styles.auditBox}>
                  <Text style={styles.subHeading}>
                    ATO AUDIT-SAFE VOID / CREDIT NOTE
                  </Text>
                  <Text style={styles.helperNote}>
                    Issued tax invoices are locked in the audit trail and can never be silently deleted. Void or issue a linked Credit Note instead.
                  </Text>
                  <View style={styles.modeRow}>
                    <FieldButton
                      label="VOID DOCUMENT"
                      variant="danger"
                      onPress={() => {
                        setAuditError(null);
                        setAuditPanel((p) => (p === 'void' ? 'none' : 'void'));
                      }}
                      style={styles.flex}
                    />
                    {selectedDoc.doc_type === 'invoice' ? (
                      <FieldButton
                        label="ISSUE CREDIT NOTE"
                        variant="outline"
                        onPress={() => {
                          setAuditError(null);
                          setAuditPanel((p) =>
                            p === 'credit' ? 'none' : 'credit'
                          );
                        }}
                        style={styles.flex}
                      />
                    ) : null}
                  </View>

                  {auditPanel !== 'none' ? (
                    <View style={styles.auditForm}>
                      <FieldTextInput
                        label={
                          auditPanel === 'void'
                            ? 'Void Reason (Required) *'
                            : 'Credit Note Reason (Required) *'
                        }
                        value={auditReason}
                        onChangeText={setAuditReason}
                        maxLength={MAX_LENGTHS.VOID_REASON}
                        placeholder={
                          auditPanel === 'void'
                            ? 'e.g. Entered wrong client, re-issuing'
                            : 'e.g. Returned unused switchboard module'
                        }
                        error={auditError ?? undefined}
                      />
                      {auditPanel === 'credit' ? (
                        <FieldTextInput
                          label="Credit Amount ($ — leave blank for full invoice)"
                          value={creditAmountInput}
                          onChangeText={setCreditAmountInput}
                          maxLength={MAX_LENGTHS.PAYMENT_AMOUNT_INPUT}
                          placeholder={centsToInputString(
                            selectedDoc.total_cents
                          )}
                          keyboardType="decimal-pad"
                          sensitive
                        />
                      ) : null}
                      <FieldButton
                        label={
                          auditPanel === 'void'
                            ? `CONFIRM VOID ${selectedDoc.doc_number}`
                            : `CREATE LINKED CREDIT NOTE`
                        }
                        variant={auditPanel === 'void' ? 'danger' : 'primary'}
                        loading={
                          busyAction === 'void-doc' ||
                          busyAction === 'credit-note'
                        }
                        onPress={
                          auditPanel === 'void'
                            ? handleVoidSelectedDoc
                            : handleIssueCreditNote
                        }
                      />
                    </View>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : (
            <View style={styles.card}>
              <Text style={styles.sectionTitle}>3. EXPORT &amp; AUDIT TRAIL</Text>
              <Text style={styles.helperNote}>
                Tap ISSUE QUOTE or ISSUE INVOICE above to generate a numbered ATO document, export its offline A4 PDF, and record deposits.
              </Text>
            </View>
          )}

          {/* SECTION 4: DOCUMENT AUDIT TRAIL HISTORY */}
          {documents.length > 0 ? (
            <View style={styles.card}>
              <Text style={styles.sectionTitle}>
                4. DOCUMENT AUDIT TRAIL ({documents.length})
              </Text>
              {documents.map((doc) => {
                const isSelected = doc.id === selectedDoc?.id;
                const linkedDoc = doc.related_document_id
                  ? documents.find((d) => d.id === doc.related_document_id) ??
                    null
                  : null;
                return (
                  <Pressable
                    key={doc.id}
                    accessibilityRole="button"
                    onPress={() => {
                      setSelectedDocId(doc.id);
                      setAuditPanel('none');
                      setPaymentError(null);
                      setAuditError(null);
                    }}
                    style={({ pressed }) => [
                      styles.auditRow,
                      isSelected && styles.auditRowSelected,
                      pressed && styles.pressed,
                    ]}
                  >
                    <View style={styles.flex}>
                      <Text style={styles.auditRowTitle}>
                        {doc.doc_number} • {doc.doc_type.replace('_', ' ').toUpperCase()}
                      </Text>
                      <Text style={styles.auditRowMeta}>
                        {formatCentsToDollars(doc.total_cents)} •{' '}
                        {doc.status.toUpperCase()}
                        {linkedDoc
                          ? ` • Ref ${linkedDoc.doc_number}`
                          : ''}
                      </Text>
                    </View>
                    <Text
                      style={[
                        styles.selectTag,
                        isSelected && styles.selectTagSelected,
                      ]}
                    >
                      {isSelected ? 'ACTIVE' : 'VIEW'}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>

      {/* QUICK KIT PICKER MODAL */}
      <Modal
        visible={kitModalVisible}
        animationType="slide"
        transparent={false}
        onRequestClose={() => setKitModalVisible(false)}
      >
        <SafeAreaView style={styles.root}>
          <View style={styles.topHeader}>
            <FieldButton
              label="CLOSE"
              variant="secondary"
              onPress={() => setKitModalVisible(false)}
              style={styles.backButton}
            />
            <View style={styles.headerTitleWrap}>
              <Text style={styles.headerTitle}>+ QUICK KIT PICKER</Text>
              <Text style={styles.headerSub}>
                1-tap line item bundles for{' '}
                {(profile?.trade_pack ?? 'general').toUpperCase()}
              </Text>
            </View>
          </View>

          {kitError ? (
            <View style={styles.errorBanner}>
              <Text style={styles.errorBannerText}>{kitError}</Text>
            </View>
          ) : null}

          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.scrollContent}
            keyboardShouldPersistTaps="handled"
          >
            {lineItems.length > 0 ? (
              <View style={styles.card}>
                <Text style={styles.sectionTitle}>
                  SAVE CURRENT ITEMS AS QUICK KIT
                </Text>
                <FieldTextInput
                  label="New Quick Kit Name"
                  value={newKitName}
                  onChangeText={setNewKitName}
                  maxLength={MAX_LENGTHS.QUICK_KIT_NAME}
                  placeholder="e.g. Hot Water Element + Thermostat"
                />
                <FieldButton
                  label="SAVE QUICK KIT"
                  variant="outline"
                  loading={busyAction === 'save-kit'}
                  onPress={handleSaveCustomKit}
                />
              </View>
            ) : null}

            {allQuickKits.map((kit) => {
              let previewCount = 0;
              let previewSumCents = 0;
              try {
                const items = parseQuickKitItems(kit.items_json);
                previewCount = items.length;
                previewSumCents = calculateDocumentTotals({
                  lines: items.map((i) => ({
                    qty: i.qty,
                    unit_price_cents: i.unit_price_cents,
                    is_tax_inclusive: isTaxInclusive,
                    gst_applicable: gstRegistered ? i.gst_applicable : false,
                  })),
                  gst_registered: gstRegistered,
                  doc_type: 'quote',
                }).total_cents;
              } catch {
                previewCount = 0;
              }
              return (
                <View key={kit.id} style={styles.kitCard}>
                  <Text style={styles.kitTitle}>{kit.name}</Text>
                  <Text style={styles.kitMeta}>
                    {previewCount} item{previewCount === 1 ? '' : 's'} • Est.{' '}
                    {formatCentsToDollars(previewSumCents)}
                  </Text>
                  <FieldButton
                    label="+ ADD KIT TO JOB"
                    variant="primary"
                    loading={busyAction === `kit-${kit.id}`}
                    onPress={() => handleApplyQuickKit(kit)}
                  />
                </View>
              );
            })}
          </ScrollView>
        </SafeAreaView>
      </Modal>

      <SignatureKioskModal
        visible={kioskPurpose !== null}
        purpose={kioskPurpose ?? 'approve_quote'}
        businessName={profile?.name ?? ''}
        clientName={client?.name ?? 'Walk-In Customer'}
        referenceLabel={
          kioskPurpose === 'sign_timesheet'
            ? parsedTradeMeta.rigger?.po_number
              ? `PO ${parsedTradeMeta.rigger.po_number}`
              : selectedDoc?.doc_number ?? 'TIMESHEET'
            : selectedDoc?.doc_number ?? activeQuote?.doc_number ?? 'QUOTE'
        }
        summaryLabel={
          kioskPurpose === 'sign_timesheet'
            ? `Shift Total: ${formatCentsToDollars(
                calculateRiggerShiftBreakdown(
                  parsedTradeMeta.rigger?.shift ?? createEmptyRiggerMeta().shift
                ).shift_total_cents
              )}`
            : `Total: ${formatCentsToDollars(
                selectedDoc?.total_cents ?? liveTotals.total_cents
              )}`
        }
        initialSignerName={
          kioskPurpose === 'sign_timesheet'
            ? parsedTradeMeta.rigger?.supervisor_name ?? ''
            : parsedTradeMeta.quote_approval?.signer_name ?? client?.name ?? ''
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
    padding: 24,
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
    minWidth: 100,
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
    fontSize: 13,
    fontWeight: '800',
    marginTop: 2,
  },
  taxBar: {
    flexDirection: 'row',
    paddingHorizontal: ERGONOMICS.SPACING_MD,
    paddingVertical: ERGONOMICS.SPACING_SM,
    gap: 8,
    backgroundColor: FIELD_COLORS.surface,
    borderBottomWidth: 1,
    borderBottomColor: FIELD_COLORS.border,
  },
  taxToggleBtn: {
    flex: 1,
    minHeight: 48,
    borderRadius: 8,
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.border,
    backgroundColor: FIELD_COLORS.bg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  taxToggleBtnSelected: {
    backgroundColor: FIELD_COLORS.amber,
    borderColor: FIELD_COLORS.amber,
  },
  taxToggleText: {
    color: FIELD_COLORS.text,
    fontSize: 14,
    fontWeight: '900',
    letterSpacing: 0.4,
  },
  taxToggleTextSelected: {
    color: FIELD_COLORS.blackText,
  },
  pressed: {
    opacity: 0.85,
  },
  infoBanner: {
    backgroundColor: FIELD_COLORS.surfaceElevated,
    borderBottomWidth: 1,
    borderBottomColor: FIELD_COLORS.border,
    paddingHorizontal: ERGONOMICS.SPACING_MD,
    paddingVertical: 8,
  },
  infoBannerText: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 13,
    fontWeight: '700',
  },
  atoWarningBanner: {
    marginHorizontal: ERGONOMICS.SPACING_MD,
    marginTop: ERGONOMICS.SPACING_SM,
    backgroundColor: '#2A1803',
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.amber,
    borderRadius: ERGONOMICS.RADIUS,
    padding: 12,
  },
  atoWarningTitle: {
    color: FIELD_COLORS.amber,
    fontSize: 13,
    fontWeight: '900',
    letterSpacing: 0.6,
    marginBottom: 4,
  },
  atoWarningBody: {
    color: FIELD_COLORS.text,
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 8,
  },
  atoInlineFix: {
    marginTop: 4,
  },
  errorBanner: {
    marginHorizontal: ERGONOMICS.SPACING_MD,
    marginTop: ERGONOMICS.SPACING_SM,
    backgroundColor: '#2B0B0E',
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.dangerRed,
    borderRadius: ERGONOMICS.RADIUS,
    padding: 10,
  },
  errorBannerText: {
    color: FIELD_COLORS.dangerRed,
    fontSize: 14,
    fontWeight: '800',
  },
  successBanner: {
    marginHorizontal: ERGONOMICS.SPACING_MD,
    marginTop: ERGONOMICS.SPACING_SM,
    backgroundColor: '#06281E',
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.successGreen,
    borderRadius: ERGONOMICS.RADIUS,
    padding: 10,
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
    paddingBottom: 32,
  },
  card: {
    backgroundColor: FIELD_COLORS.surface,
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.border,
    borderRadius: ERGONOMICS.RADIUS,
    padding: ERGONOMICS.SPACING_MD,
    marginBottom: ERGONOMICS.SPACING_MD,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 10,
  },
  sectionTitle: {
    color: FIELD_COLORS.amber,
    fontSize: 14,
    fontWeight: '900',
    letterSpacing: 0.8,
    marginBottom: 10,
  },
  quickKitTriggerBtn: {
    minHeight: 44,
    paddingVertical: 8,
    paddingHorizontal: 12,
  },
  helperNote: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 10,
  },
  lineItemCard: {
    backgroundColor: FIELD_COLORS.bg,
    borderWidth: 1,
    borderColor: FIELD_COLORS.border,
    borderRadius: 8,
    padding: 12,
    marginBottom: 10,
  },
  lineItemTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  typeBadge: {
    backgroundColor: FIELD_COLORS.surfaceElevated,
    borderWidth: 1,
    borderColor: FIELD_COLORS.amber,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  typeBadgeText: {
    color: FIELD_COLORS.amber,
    fontSize: 11,
    fontWeight: '900',
    letterSpacing: 0.5,
  },
  lineTotalAmount: {
    color: FIELD_COLORS.text,
    fontSize: 17,
    fontWeight: '900',
  },
  lineDesc: {
    color: FIELD_COLORS.text,
    fontSize: 16,
    fontWeight: '800',
    marginBottom: 4,
  },
  lineMeta: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 10,
  },
  lineActionRow: {
    flexDirection: 'row',
    gap: 10,
  },
  lineHalfBtn: {
    flex: 1,
    minHeight: 46,
    paddingVertical: 8,
  },
  editorBox: {
    marginTop: 8,
    borderTopWidth: 1,
    borderTopColor: FIELD_COLORS.border,
    paddingTop: 14,
  },
  editorHeading: {
    color: FIELD_COLORS.text,
    fontSize: 14,
    fontWeight: '900',
    letterSpacing: 0.6,
    marginBottom: 10,
  },
  typeGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 12,
  },
  typePill: {
    minHeight: 46,
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.border,
    backgroundColor: FIELD_COLORS.bg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  typePillSelected: {
    backgroundColor: FIELD_COLORS.amber,
    borderColor: FIELD_COLORS.amber,
  },
  typePillText: {
    color: FIELD_COLORS.text,
    fontSize: 13,
    fontWeight: '900',
  },
  typePillTextSelected: {
    color: FIELD_COLORS.blackText,
  },
  twoColRow: {
    flexDirection: 'row',
    gap: 10,
  },
  halfCol: {
    flex: 1,
  },
  modeRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 4,
  },
  cancelEditBtn: {
    minWidth: 110,
  },
  totalsBox: {
    backgroundColor: FIELD_COLORS.bg,
    borderWidth: 1,
    borderColor: FIELD_COLORS.border,
    borderRadius: 8,
    padding: 12,
    marginBottom: 12,
  },
  totalRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 4,
  },
  totalLabel: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 15,
    fontWeight: '700',
  },
  totalValue: {
    color: FIELD_COLORS.text,
    fontSize: 16,
    fontWeight: '800',
  },
  grandTotalRow: {
    borderTopWidth: 1,
    borderTopColor: FIELD_COLORS.border,
    marginTop: 6,
    paddingTop: 8,
  },
  grandTotalLabel: {
    color: FIELD_COLORS.amber,
    fontSize: 16,
    fontWeight: '900',
  },
  grandTotalValue: {
    color: FIELD_COLORS.amber,
    fontSize: 22,
    fontWeight: '900',
  },
  convertBtn: {
    marginBottom: 10,
  },
  kioskButtonStack: {
    marginTop: 10,
    gap: 8,
  },
  docSummaryBox: {
    backgroundColor: FIELD_COLORS.bg,
    borderWidth: 1,
    borderColor: FIELD_COLORS.border,
    borderRadius: 8,
    padding: 12,
    marginBottom: 14,
  },
  docSummaryHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 8,
    gap: 8,
  },
  docNumHeading: {
    color: FIELD_COLORS.text,
    fontSize: 16,
    fontWeight: '900',
    flex: 1,
  },
  docStatusBadge: {
    backgroundColor: FIELD_COLORS.amber,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  docBadgeVoid: {
    backgroundColor: FIELD_COLORS.dangerRed,
  },
  docBadgePaid: {
    backgroundColor: FIELD_COLORS.successGreen,
  },
  docStatusBadgeText: {
    color: FIELD_COLORS.blackText,
    fontSize: 12,
    fontWeight: '900',
  },
  docBadgeTextLight: {
    color: FIELD_COLORS.text,
  },
  auditNoteText: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 13,
    fontWeight: '700',
    marginTop: 6,
  },
  paymentBox: {
    borderTopWidth: 1,
    borderTopColor: FIELD_COLORS.border,
    paddingTop: 12,
    marginBottom: 14,
  },
  subHeading: {
    color: FIELD_COLORS.text,
    fontSize: 13,
    fontWeight: '900',
    letterSpacing: 0.6,
    marginBottom: 8,
  },
  shareBox: {
    borderTopWidth: 1,
    borderTopColor: FIELD_COLORS.border,
    paddingTop: 12,
    marginBottom: 14,
  },
  smsPreviewBox: {
    marginTop: 12,
    backgroundColor: FIELD_COLORS.bg,
    borderWidth: 1,
    borderColor: FIELD_COLORS.border,
    borderRadius: 8,
    padding: 12,
  },
  smsPreviewLabel: {
    color: FIELD_COLORS.amber,
    fontSize: 11,
    fontWeight: '900',
    marginBottom: 4,
  },
  smsPreviewText: {
    color: FIELD_COLORS.text,
    fontSize: 14,
    fontWeight: '600',
    marginBottom: 10,
  },
  smsBtn: {
    minHeight: 48,
  },
  auditBox: {
    borderTopWidth: 1,
    borderTopColor: FIELD_COLORS.border,
    paddingTop: 12,
  },
  auditForm: {
    marginTop: 12,
  },
  auditRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: FIELD_COLORS.bg,
    borderWidth: 1,
    borderColor: FIELD_COLORS.border,
    borderRadius: 8,
    padding: 12,
    marginBottom: 8,
    gap: 10,
  },
  auditRowSelected: {
    borderColor: FIELD_COLORS.amber,
  },
  auditRowTitle: {
    color: FIELD_COLORS.text,
    fontSize: 15,
    fontWeight: '800',
  },
  auditRowMeta: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 13,
    fontWeight: '600',
    marginTop: 2,
  },
  selectTag: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 12,
    fontWeight: '900',
  },
  selectTagSelected: {
    color: FIELD_COLORS.amber,
  },
  kitCard: {
    backgroundColor: FIELD_COLORS.surface,
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.border,
    borderRadius: ERGONOMICS.RADIUS,
    padding: ERGONOMICS.SPACING_MD,
    marginBottom: ERGONOMICS.SPACING_MD,
  },
  kitTitle: {
    color: FIELD_COLORS.text,
    fontSize: 17,
    fontWeight: '900',
    marginBottom: 4,
  },
  kitMeta: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 13,
    fontWeight: '700',
    marginBottom: 12,
  },
});
