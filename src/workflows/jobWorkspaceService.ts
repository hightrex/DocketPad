/**
 * Pure TypeScript Offline Job Workspace & Onboarding Service.
 * Orchestrates encrypted SQLite repositories, strict domain validation,
 * and app-private sandboxed media storage.
 */

import {
  createRepositories,
  type BusinessProfile,
  type Client,
  type DatabaseExecutor,
  type DocketPadRepositories,
  type Job,
  type JobStatus,
  type LineItem,
  type Photo,
  type PhotoType,
} from '../db';
import {
  addGstToExclusiveCents,
  createSkippedBusinessProfile,
  validateBusinessProfileInput,
  validateClientInput,
  validateJobNotes,
  validateReceiptMarkupInput,
  type BusinessProfileFormInput,
  type ClientFormInput,
} from '../domain';
import {
  assertSafeMediaFileDeletionPath,
  processAndSaveToSandbox,
  resolveSandboxedMediaPath,
  type ImageSourceInput,
  type PhotoSandboxRuntime,
} from '../media/photoSandbox';

export class FormValidationError extends Error {
  constructor(
    message: string,
    public readonly fieldErrors: Record<string, string>
  ) {
    super(message);
    this.name = 'FormValidationError';
  }
}

export async function saveOnboardingBusinessProfile(
  repos: DocketPadRepositories,
  rawInput: BusinessProfileFormInput,
  existing?: BusinessProfile | null
): Promise<BusinessProfile> {
  const result = validateBusinessProfileInput(rawInput, existing);
  if (!result.ok) {
    const firstMsg = Object.values(result.errors)[0] ?? 'Invalid profile details.';
    throw new FormValidationError(firstMsg, result.errors);
  }
  await repos.businessProfile.upsert(result.value);
  return result.value;
}

export async function skipOnboardingBusinessProfile(
  repos: DocketPadRepositories
): Promise<BusinessProfile> {
  const skipped = createSkippedBusinessProfile();
  await repos.businessProfile.upsert(skipped);
  return skipped;
}

export type EnsureJobParams =
  | {
      readonly existingJobId: string;
      readonly clientId: string;
      readonly notes?: string;
      readonly status?: JobStatus;
      readonly nowIso: string;
      readonly generateId: () => string;
    }
  | {
      readonly existingJobId: null;
      readonly existingClientId: string;
      readonly notes?: string;
      readonly status?: JobStatus;
      readonly nowIso: string;
      readonly generateId: () => string;
    }
  | {
      readonly existingJobId: null;
      readonly newClient: ClientFormInput;
      readonly notes?: string;
      readonly status?: JobStatus;
      readonly nowIso: string;
      readonly generateId: () => string;
    };

/**
 * Ensures a `Job` row (and inline `Client` if newly created) exists in SQLite inside an exclusive transaction.
 */
export async function ensureJobPersistedWithClient(
  executor: DatabaseExecutor,
  repos: DocketPadRepositories,
  params: EnsureJobParams
): Promise<{ readonly job: Job; readonly client: Client }> {
  const notesText = params.notes ?? '';
  const notesValidation = validateJobNotes(notesText);
  if (!notesValidation.ok) {
    throw new FormValidationError(
      notesValidation.errors.notes ?? 'Invalid notes.',
      notesValidation.errors
    );
  }

  if (params.existingJobId !== null) {
    const existingJob = await repos.jobs.getById(params.existingJobId);
    if (!existingJob) {
      throw new Error(`Job not found: ${params.existingJobId}`);
    }
    const client = await repos.clients.getById(params.clientId);
    if (!client) {
      throw new Error(`Client not found: ${params.clientId}`);
    }

    const updatedStatus = params.status ?? existingJob.status;
    await repos.jobs.update(existingJob.id, {
      client_id: client.id,
      status: updatedStatus,
      notes: notesValidation.value,
      updated_at: params.nowIso,
    });

    const refreshed = await repos.jobs.getById(existingJob.id);
    if (!refreshed) {
      throw new Error(`Failed to reload job: ${existingJob.id}`);
    }
    return { job: refreshed, client };
  }

  let createdClient: Client | null = null;
  let targetClientId = '';

  if ('newClient' in params) {
    const clientValidation = validateClientInput(params.newClient);
    if (!clientValidation.ok) {
      const firstMsg =
        Object.values(clientValidation.errors)[0] ?? 'Invalid client details.';
      throw new FormValidationError(firstMsg, clientValidation.errors);
    }

    createdClient = {
      id: params.generateId(),
      name: clientValidation.value.name,
      phone: clientValidation.value.phone,
      email: null,
      abn: clientValidation.value.abn,
      address: clientValidation.value.address,
    };
    targetClientId = createdClient.id;
  } else {
    const existingClient = await repos.clients.getById(params.existingClientId);
    if (!existingClient) {
      throw new Error(`Selected client not found: ${params.existingClientId}`);
    }
    createdClient = existingClient;
    targetClientId = existingClient.id;
  }

  const newJob: Job = {
    id: params.generateId(),
    client_id: targetClientId,
    status: params.status ?? 'active',
    trade_meta_json: null,
    notes: notesValidation.value.length > 0 ? notesValidation.value : null,
    created_at: params.nowIso,
    updated_at: params.nowIso,
  };

  await executor.withTransactionAsync(async (tx) => {
    const txRepos = createRepositories(tx);
    if ('newClient' in params && createdClient) {
      await txRepos.clients.create(createdClient);
    }
    await txRepos.jobs.create(newJob);
  });

  if (!createdClient) {
    throw new Error('Failed to resolve client for newly created job.');
  }

  return { job: newJob, client: createdClient };
}

/**
 * Atomically creates an inline `Client` and links an existing `Job` to it inside a single transaction
 * (without creating or deleting any temporary `Job` rows).
 */
export async function createInlineClientAndLinkToJob(
  executor: DatabaseExecutor,
  _repos: DocketPadRepositories,
  params: {
    readonly jobId: string;
    readonly newClient: ClientFormInput;
    readonly nowIso: string;
    readonly generateId: () => string;
  }
): Promise<Client> {
  const clientValidation = validateClientInput(params.newClient);
  if (!clientValidation.ok) {
    const firstMsg =
      Object.values(clientValidation.errors)[0] ?? 'Invalid client details.';
    throw new FormValidationError(firstMsg, clientValidation.errors);
  }

  const createdClient: Client = {
    id: params.generateId(),
    name: clientValidation.value.name,
    phone: clientValidation.value.phone,
    email: null,
    abn: clientValidation.value.abn,
    address: clientValidation.value.address,
  };

  await executor.withTransactionAsync(async (tx) => {
    const txRepos = createRepositories(tx);
    const existingJob = await txRepos.jobs.getById(params.jobId);
    if (!existingJob) {
      throw new Error(`Job not found: ${params.jobId}`);
    }
    await txRepos.clients.create(createdClient);
    await txRepos.jobs.update(params.jobId, {
      client_id: createdClient.id,
      updated_at: params.nowIso,
    });
  });

  return createdClient;
}

/**
 * Strips EXIF/GPS, compresses to <=1600px JPEG in the private sandbox, and persists a `Photo` row.
 * Supplier receipts (`type === 'receipt'`) are strictly forced to `include_on_pdf = false`.
 * Cleans up the newly written sandbox file if the database insert fails.
 */
export async function attachSandboxedPhotoToJob(
  repos: DocketPadRepositories,
  sandboxRuntime: PhotoSandboxRuntime,
  params: {
    readonly jobId: string;
    readonly source: ImageSourceInput;
    readonly type: PhotoType;
    readonly includeOnPdf?: boolean;
    readonly caption?: string | null;
    readonly nowIso: string;
  }
): Promise<Photo> {
  const saved = await processAndSaveToSandbox(
    params.source,
    { type: params.type },
    sandboxRuntime
  );

  // Receipts are strictly private and never included on customer PDFs.
  const includeOnPdf =
    params.type === 'receipt' ? false : (params.includeOnPdf ?? true);

  const photo: Photo = {
    id: sandboxRuntime.generateId(),
    job_id: params.jobId,
    file_path: saved.filePath,
    type: params.type,
    include_on_pdf: includeOnPdf,
    caption: params.caption ?? null,
    created_at: params.nowIso,
  };

  try {
    await repos.photos.create(photo);
    await repos.jobs.update(params.jobId, { updated_at: params.nowIso });
  } catch (err) {
    await sandboxRuntime.deleteFileIdempotent(saved.filePath);
    throw err;
  }
  return photo;
}

/**
 * Toggles `include_on_pdf` for a `job_proof` photo while blocking enabling PDF inclusion for `receipt` photos.
 */
export async function setPhotoIncludeOnPdf(
  repos: DocketPadRepositories,
  photoId: string,
  includeOnPdf: boolean
): Promise<Photo> {
  const existing = await repos.photos.getById(photoId);
  if (!existing) {
    throw new Error(`Photo not found: ${photoId}`);
  }
  if (existing.type === 'receipt' && includeOnPdf) {
    throw new Error(
      'Supplier receipts are strictly private and cannot be included on customer PDFs.'
    );
  }
  await repos.photos.update(photoId, { include_on_pdf: includeOnPdf });
  const updated = await repos.photos.getById(photoId);
  if (!updated) {
    throw new Error(`Failed to reload photo: ${photoId}`);
  }
  return updated;
}

/**
 * Replaces a sandboxed photo with its flattened red-markup composite (EXIF-stripped, <=1600px JPEG)
 * and deletes the old sandbox file.
 */
export async function overwritePhotoWithMarkup(
  repos: DocketPadRepositories,
  sandboxRuntime: PhotoSandboxRuntime,
  params: {
    readonly photoId: string;
    readonly flattenedUri: string;
    readonly nowIso: string;
  }
): Promise<Photo> {
  const existing = await repos.photos.getById(params.photoId);
  if (!existing) {
    throw new Error(`Photo not found: ${params.photoId}`);
  }

  const resolvedExistingPath =
    resolveSandboxedMediaPath(
      existing.file_path,
      sandboxRuntime.documentDirectory
    ) ?? existing.file_path;
  assertSafeMediaFileDeletionPath(
    resolvedExistingPath,
    sandboxRuntime.documentDirectory
  );

  const saved = await processAndSaveToSandbox(
    { uri: params.flattenedUri },
    { type: existing.type },
    sandboxRuntime
  );

  try {
    await repos.photos.update(existing.id, { file_path: saved.filePath });
    await repos.jobs.update(existing.job_id, { updated_at: params.nowIso });
  } catch (err) {
    await sandboxRuntime.deleteFileIdempotent(saved.filePath);
    throw err;
  }

  if (resolvedExistingPath !== saved.filePath) {
    await sandboxRuntime.deleteFileIdempotent(resolvedExistingPath);
  }

  const updated = await repos.photos.getById(existing.id);
  if (!updated) {
    throw new Error(`Failed to reload photo after markup: ${existing.id}`);
  }
  return updated;
}

/**
 * Deletes a photo row from SQLite and removes its private sandbox file from disk.
 */
export async function removeSandboxedPhoto(
  repos: DocketPadRepositories,
  sandboxRuntime: PhotoSandboxRuntime,
  photoId: string,
  nowIso: string
): Promise<void> {
  const existing = await repos.photos.getById(photoId);
  if (!existing) {
    return;
  }
  const resolvedExistingPath =
    resolveSandboxedMediaPath(
      existing.file_path,
      sandboxRuntime.documentDirectory
    ) ?? existing.file_path;
  assertSafeMediaFileDeletionPath(
    resolvedExistingPath,
    sandboxRuntime.documentDirectory
  );
  await repos.photos.deleteById(photoId);
  await repos.jobs.update(existing.job_id, { updated_at: nowIso });
  await sandboxRuntime.deleteFileIdempotent(resolvedExistingPath);
}

/**
 * Validates receipt cost + quick-markup percentage (+20%, +25%, +30%) and adds a billable `part` line item.
 */
export async function addReceiptMarkupLineItem(
  executor: DatabaseExecutor,
  repos: DocketPadRepositories,
  params: {
    readonly jobId: string;
    readonly costInput: string;
    readonly descriptionInput: string;
    readonly markupPct: number;
    readonly isTaxInclusive: boolean;
    readonly gstRegistered: boolean;
    readonly nowIso: string;
    readonly generateId: () => string;
  }
): Promise<LineItem> {
  const validation = validateReceiptMarkupInput({
    costInput: params.costInput,
    descriptionInput: params.descriptionInput,
    markupPct: params.markupPct,
  });

  if (!validation.ok) {
    const firstMsg =
      Object.values(validation.errors)[0] ?? 'Invalid receipt markup input.';
    throw new FormValidationError(firstMsg, validation.errors);
  }

  const storedCostPriceCents =
    !params.isTaxInclusive && params.gstRegistered
      ? addGstToExclusiveCents(validation.value.costPriceCents).total_cents
      : validation.value.costPriceCents;

  const lineItem: LineItem = {
    id: params.generateId(),
    job_id: params.jobId,
    type: 'part',
    description: validation.value.description,
    qty: 1,
    unit_price_cents: validation.value.unitPriceCents,
    is_tax_inclusive: params.isTaxInclusive,
    gst_applicable: params.gstRegistered,
    cost_price_cents: storedCostPriceCents,
  };

  await executor.withTransactionAsync(async (tx) => {
    const txRepos = createRepositories(tx);
    await txRepos.lineItems.create(lineItem);
    await txRepos.jobs.update(params.jobId, { updated_at: params.nowIso });
  });

  return lineItem;
}
