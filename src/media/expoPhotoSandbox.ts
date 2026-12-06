/**
 * Native Expo implementation of `PhotoSandboxRuntime` & Camera/Gallery Pickers.
 * Strictly writes captured/imported photos ONLY into `FileSystem.documentDirectory` (never Camera Roll).
 */

import * as Crypto from 'expo-crypto';
import * as FileSystem from 'expo-file-system';
import * as ImageManipulator from 'expo-image-manipulator';
import * as ImagePicker from 'expo-image-picker';

import type {
  ImageSourceInput,
  ManipulatedJpegOutput,
  PhotoSandboxRuntime,
} from './photoSandbox';

export const expoPhotoSandboxRuntime: PhotoSandboxRuntime = {
  get documentDirectory(): string | null {
    return FileSystem.documentDirectory;
  },

  get cacheDirectory(): string | null {
    return FileSystem.cacheDirectory;
  },

  generateId(): string {
    return Crypto.randomUUID();
  },

  async ensureDirectoryExists(dirUri: string): Promise<void> {
    await FileSystem.makeDirectoryAsync(dirUri, { intermediates: true });
  },

  async manipulateToJpegBase64(
    sourceUri: string,
    resizeWidth: number | undefined,
    compressQuality: number
  ): Promise<ManipulatedJpegOutput> {
    const actions: ImageManipulator.Action[] =
      resizeWidth !== undefined ? [{ resize: { width: resizeWidth } }] : [];

    const result = await ImageManipulator.manipulateAsync(sourceUri, actions, {
      compress: compressQuality,
      format: ImageManipulator.SaveFormat.JPEG,
      base64: true,
    });

    if (!result.base64) {
      throw new Error('ImageManipulator did not return JPEG base64 data.');
    }

    return {
      uri: result.uri,
      width: result.width,
      height: result.height,
      base64: result.base64,
    };
  },

  async writeBase64File(targetUri: string, base64: string): Promise<void> {
    await FileSystem.writeAsStringAsync(targetUri, base64, {
      encoding: FileSystem.EncodingType.Base64,
    });
  },

  async deleteFileIdempotent(uri: string): Promise<void> {
    await FileSystem.deleteAsync(uri, { idempotent: true });
  },
};

export type ImageCaptureSource = 'camera' | 'gallery';

export class MediaPermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaPermissionError';
  }
}

/**
 * Captures a photo via device camera or selects one from gallery without requesting EXIF or writing to Camera Roll.
 */
export async function pickOrCaptureImage(
  source: ImageCaptureSource
): Promise<ImageSourceInput | null> {
  if (source === 'camera') {
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (!perm.granted) {
      throw new MediaPermissionError(
        'Camera permission is required to take job or receipt photos.'
      );
    }

    const result = await ImagePicker.launchCameraAsync({
      mediaTypes: ['images'],
      allowsEditing: false,
      exif: false,
      quality: 1,
    });

    if (result.canceled || !result.assets || result.assets.length === 0) {
      return null;
    }

    const asset = result.assets[0];
    if (!asset) {
      return null;
    }

    return {
      uri: asset.uri,
      width: asset.width,
      height: asset.height,
    };
  }

  const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
  if (!perm.granted) {
    throw new MediaPermissionError(
      'Photo library permission is required to attach photos from gallery.'
    );
  }

  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images'],
    allowsEditing: false,
    exif: false,
    quality: 1,
  });

  if (result.canceled || !result.assets || result.assets.length === 0) {
    return null;
  }

  const asset = result.assets[0];
  if (!asset) {
    return null;
  }

  return {
    uri: asset.uri,
    width: asset.width,
    height: asset.height,
  };
}
