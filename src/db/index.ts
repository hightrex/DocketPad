/**
 * Public pure-TypeScript database exports (safe to import in Node/Jest without native mocks).
 * For the native `expo-sqlite` singleton connection, import from `./client`.
 */

export { bootstrapEncryptedConnection, SqlCipherUnavailableError } from './bootstrap';
export {
  assertIntegerCents,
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
export {
  PRAGMA_CIPHER_VERSION,
  PRAGMA_FOREIGN_KEYS_ON,
  PRAGMA_JOURNAL_WAL,
  PRAGMA_SECURE_DELETE_ON,
  SCHEMA_STATEMENTS,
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
