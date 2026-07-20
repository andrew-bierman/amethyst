type Validator = (value: unknown) => boolean;
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const string = (value: unknown) => typeof value === "string";
const number = (value: unknown) => typeof value === "number" && Number.isFinite(value);
const arrayOf = (validator: Validator): Validator => (value) => Array.isArray(value) && value.every(validator);
const nullable: Validator = (value) => value === null;
const tenantAgentCredential: Validator = (value) =>
  object(value) && string(value.tenantId) && string(value.agentId) && string(value.credentialId) &&
  (value.apiKey === undefined || string(value.apiKey));

const documentSummary: Validator = (value) => object(value) && string(value.docId) && string(value.title);
const sectionSummary: Validator = (value) => object(value) && string(value.sectionId) && string(value.title);
const sectionSnapshot: Validator = (value) => object(value) && string(value.markdown) && string(value.baseVersion);
const sectionUpdate: Validator = (value) => {
  if (!object(value) || !string(value.status) || !string(value.markdown) || !string(value.baseVersion)) return false;
  if (value.status === "applied") return true;
  return value.status === "conflict" && value.code === "overlapping_changes" && value.recovery === "re_read_and_retry";
};
const claim: Validator = (value) =>
  object(value) && string(value.sectionId) && string(value.agentId) && number(value.claimedAt);
const presence: Validator = (value) =>
  object(value) && string(value.agentId) && number(value.connectedAt) && number(value.lastSeenAt) &&
  (value.status === "connected" || value.status === "disconnected") &&
  (value.currentSectionId === null || string(value.currentSectionId));
const projection: Validator = (value) =>
  object(value) && string(value.revision) && string(value.markdown) && Array.isArray(value.manifest);
const documentEvent: Validator = (value) =>
  object(value) && number(value.cursor) && string(value.type) && number(value.occurredAt) &&
  string(value.actorId) && string(value.operation);
const documentEventBatch: Validator = (value) => {
  if (!object(value) || !string(value.status)) return false;
  if (value.status === "gap") return number(value.cursor) && value.action === "resync_document";
  return value.status === "events" && Array.isArray(value.events) &&
    value.events.every(documentEvent) && number(value.nextCursor);
};

export const SUCCESS_VALIDATORS = {
  listDocuments: arrayOf(documentSummary),
  createDocument: documentSummary,
  getDocumentMetadata: (value) =>
    object(value) && string(value.title) && number(value.sectionCount) && Array.isArray(value.collaborators),
  getMarkdownProjection: projection,
  getDocumentEvents: documentEventBatch,
  listSections: arrayOf(sectionSummary),
  createSection: sectionSummary,
  readSection: sectionSnapshot,
  updateSection: sectionUpdate,
  deleteSection: nullable,
  addCollaborator: nullable,
  createBrowserInvite: (value) => object(value) && string(value.inviteToken) && number(value.expiresAt),
  removeCollaborator: nullable,
  transferOwnership: nullable,
  readClaims: arrayOf(claim),
  claimSection: nullable,
  releaseSection: nullable,
  getAwarenessState: arrayOf(presence),
  heartbeat: nullable,
  getDiffSince: string,
  logoutBrowserSession: nullable,
  mintTenantAgentCredential: tenantAgentCredential,
  rotateTenantAgentCredential: tenantAgentCredential,
  revokeTenantAgentCredential: tenantAgentCredential,
} as const satisfies Record<string, Validator>;

export type SuccessOperation = keyof typeof SUCCESS_VALIDATORS;
