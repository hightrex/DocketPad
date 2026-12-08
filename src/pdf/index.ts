/**
 * Pure TypeScript exports for DocketPad's Zero-Trust ATO PDF Engine.
 * For native `expo-print` / `expo-sharing` runtime helpers, import from `./expoPdfRuntime`.
 */

export {
  A4_HEIGHT_PT,
  A4_WIDTH_PT,
  assertPhotoAllowedOnPdf,
  buildAtoDocumentHtml,
  escapeHtml,
  escapeHtmlMultiline,
  generateDocumentPdf,
  isPhotoAllowedOnPdf,
  loadApprovedPdfPhotos,
  loadSandboxedSignatureDataUri,
  MAX_PDF_IMAGE_BASE64_LENGTH,
  PDF_STRICT_CSP,
  PdfReceiptExclusionError,
  type BuildAtoHtmlInput,
  type EmbeddedPdfPhoto,
  type GeneratedPdfResult,
  type GenerateDocumentPdfInput,
  type PdfDocumentSnapshotFields,
  type PdfGeneratorRuntime,
} from './generator';
