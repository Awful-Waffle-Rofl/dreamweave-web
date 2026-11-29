/** DreamWeave onboarding (plan r2 step 8): the dat-free creator, its headless session, and the stored account. */
export { ACCOUNT_RECORD_KEY, getAccount, markClaimed, ensureAccount, recordCharacter, indexedDbStore, parseAccountRecord } from './credentials.js';
export type { AccountRecordV1, AccountCharacter, RecordStore } from './credentials.js';
export { parseCatalog, fetchCatalog, CATALOG_VERSION } from './catalog.js';
export type { ChargenCatalog, ChargenPreset, ChargenRules, ChargenHeritage } from './catalog.js';
export { createCharacterHeadless } from './headlessSession.js';
export type { CreateOutcome, FailureReason } from './headlessSession.js';
export { creatorCharacterCreate, characterCreateParamsFor } from './encode.js';
export { showCreatorScreen } from './creatorUi.js';
export { makeOnboarding } from './entry.js';
export { CREATOR_COPY, CREATOR_PLACEHOLDER_COPY } from './copy.js';
