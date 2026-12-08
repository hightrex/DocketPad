/**
 * Public pure-TypeScript database exports (safe to import in Node/Jest without native mocks).
 * For the native `expo-sqlite` singleton connection, import from `./client`.
 */

export {
  bootstrapEncryptedConnection,
  checkpointDatabaseWal,
  DatabaseIntegrityError,
  DatabaseMigrationError,
  SqlCipherUnavailableError,
} from './bootstrap';
export {
  assertIntegerCents,
  assertNonNegativeIntegerCents,
  assertNullableIntegerCents,
  buildParameterizedQuery,
  businessProfileQueries,
  clientQueries,
  documentQueries,
  jobQueries,
  lineItemQueries,
  photoQueries,
  quickKitQueries,
} from './queryBuilders';
export {
  BusinessProfileRepository,
  ClientsRepository,
  createRepositories,
  DocumentsRepository,
  JobsRepository,
  LineItemsRepository,
  PhotosRepository,
  QuickKitsRepository,
  type DocketPadRepositories,
} from './repositories';
export { seedDevDataIfEmpty } from './seedDevData';
export {
  createOperationMutex,
  wrapExecutorWithSerialization,
} from './serialization';
export {
  LATEST_SCHEMA_VERSION,
  PRAGMA_CIPHER_VERSION,
  PRAGMA_FOREIGN_KEYS_ON,
  PRAGMA_GET_USER_VERSION,
  PRAGMA_JOURNAL_WAL,
  PRAGMA_SECURE_DELETE_ON,
  PRAGMA_TEMP_STORE_MEMORY,
  PRAGMA_TRUSTED_SCHEMA_OFF,
  PRAGMA_WAL_CHECKPOINT_TRUNCATE,
  SCHEMA_MIGRATIONS,
  SCHEMA_STATEMENTS,
  SCHEMA_V2_AUDIT_STATEMENTS,
  SCHEMA_V3_GST_SNAPSHOT_STATEMENTS,
  SQL_VERIFY_KEY_INTEGRITY,
  type SchemaMigration,
} from './schema';
export type {
  BusinessProfile,
  Client,
  ClientPatch,
  DatabaseExecutor,
  DocumentPatch,
  DocumentRecord,
  DocumentStatus,
  DocumentType,
  Job,
  JobPatch,
  JobStatus,
  LineItem,
  LineItemPatch,
  LineItemType,
  ParameterizedQuery,
  Photo,
  PhotoPatch,
  PhotoType,
  QuickKit,
  QuickKitPatch,
  SqlBindScalar,
  SqlRunSummary,
  TradePack,
} from './types';
