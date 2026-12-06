/**
 * App-Private Sandboxed Photo Storage Pipeline.
 * Pure TypeScript with injectable `PhotoSandboxRuntime` so tests can verify
 * max-1600px compression, binary EXIF/GPS stripping, private sandbox containment,
 * and temporary file cleanup against real files on disk.
 */

import type { PhotoType } from '../db/types';
import {
  base64ToBytes,
  bytesToBase64,
  containsExifOrGpsSegment,
  stripJpegMetadataBytes,
} from './jpegExifStripper';

export const MAX_SANDBOX_IMAGE_WIDTH = 1600;
export const SANDBOX_JPEG_QUALITY = 0.75;

export class SandboxViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxViolationError';
  }
}

export interface ImageSourceInput {
  readonly uri: string;
  readonly width?: number;
  readonly height?: number;
}

export interface ManipulatedJpegOutput {
  readonly uri: string;
  readonly width: number;
  readonly height: number;
  readonly base64: string;
}

export interface PhotoSandboxRuntime {
  readonly documentDirectory: string | null;
  readonly cacheDirectory: string | null;
  generateId(): string;
  ensureDirectoryExists(dirUri: string): Promise<void>;
  manipulateToJpegBase64(
    sourceUri: string,
    resizeWidth: number | undefined,
    compressQuality: number
  ): Promise<ManipulatedJpegOutput>;
  writeBase64File(targetUri: string, base64: string): Promise<void>;
  deleteFileIdempotent(uri: string): Promise<void>;
}

export interface SavedSandboxPhoto {
  readonly filePath: string;
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
}

function normalizeDirPrefix(dirUri: string | null): string {
  if (!dirUri || dirUri.trim().length === 0) {
    throw new SandboxViolationError(
      'App private documentDirectory is unavailable; refusing to write media outside private sandbox.'
    );
  }
  return dirUri.endsWith('/') ? dirUri : `${dirUri}/`;
}

function isTemporaryMediaUri(
  uri: string,
  cacheDirectory: string | null,
  safeDocRoot: string
): boolean {
  if (uri.startsWith(safeDocRoot)) {
    return false;
  }
  if (cacheDirectory && cacheDirectory.length > 0 && uri.startsWith(cacheDirectory)) {
    return true;
  }
  return (
    uri.includes('/tmp/') ||
    uri.includes('/Caches/') ||
    uri.includes('/cache/')
  );
}
export function assertPathInsideSandbox(
  targetUri: string,
  documentDirectory: string | null
): void {
  const safeRoot = normalizeDirPrefix(documentDirectory);
  if (targetUri.includes('..') || !targetUri.startsWith(safeRoot)) {
    throw new SandboxViolationError(
      `Refusing media write outside app-private sandbox: ${targetUri}`
    );
  }
}

/**
 * Compresses & downsizes an image to max 1600px width (~75% JPEG), strips all EXIF/GPS/XMP/COM segments
 * at the binary JPEG level, saves strictly inside `documentDirectory`, and cleans up temp/cache files.
 * Never writes to the public Camera Roll / MediaLibrary.
 */
export async function processAndSaveToSandbox(
  source: ImageSourceInput,
  options: { readonly type: PhotoType },
  runtime: PhotoSandboxRuntime
): Promise<SavedSandboxPhoto> {
  const safeRoot = normalizeDirPrefix(runtime.documentDirectory);
  const subFolder = options.type === 'receipt' ? 'receipts' : 'jobs';
  const targetDir = `${safeRoot}docketpad_media/${subFolder}/`;
  assertPathInsideSandbox(targetDir, safeRoot);

  await runtime.ensureDirectoryExists(targetDir);

  const initialResizeWidth =
    source.width !== undefined && source.width > MAX_SANDBOX_IMAGE_WIDTH
      ? MAX_SANDBOX_IMAGE_WIDTH
      : undefined;

  const tempUrisToDelete = new Set<string>();
  let manipulated = await runtime.manipulateToJpegBase64(
    source.uri,
    initialResizeWidth,
    SANDBOX_JPEG_QUALITY
  );
  if (manipulated.uri !== source.uri) {
    tempUrisToDelete.add(manipulated.uri);
  }

  // If caller did not know source dimensions and native image exceeded 1600px wide, resize in a second pass.
  if (manipulated.width > MAX_SANDBOX_IMAGE_WIDTH) {
    const secondPass = await runtime.manipulateToJpegBase64(
      manipulated.uri,
      MAX_SANDBOX_IMAGE_WIDTH,
      SANDBOX_JPEG_QUALITY
    );
    if (secondPass.uri !== source.uri) {
      tempUrisToDelete.add(secondPass.uri);
    }
    manipulated = secondPass;
  }

  const rawBytes = base64ToBytes(manipulated.base64);
  const cleanBytes = stripJpegMetadataBytes(rawBytes);

  if (containsExifOrGpsSegment(cleanBytes)) {
    throw new Error('EXIF/GPS metadata verification failed after binary strip.');
  }

  const cleanBase64 = bytesToBase64(cleanBytes);
  const filePath = `${targetDir}${runtime.generateId()}.jpg`;
  assertPathInsideSandbox(filePath, safeRoot);

  await runtime.writeBase64File(filePath, cleanBase64);

  // Clean up temporary manipulator outputs and cache picker artifacts (never delete target or user library).
  for (const tempUri of tempUrisToDelete) {
    if (tempUri !== filePath) {
      await runtime.deleteFileIdempotent(tempUri);
    }
  }
  if (
    source.uri !== filePath &&
    isTemporaryMediaUri(source.uri, runtime.cacheDirectory, safeRoot)
  ) {
    await runtime.deleteFileIdempotent(source.uri);
  }

  return {
    filePath,
    width: manipulated.width,
    height: manipulated.height,
    byteLength: cleanBytes.length,
  };
}
