import { DurableObject } from "cloudflare:workers";
import type { Env } from "../types.ts";
import type { SectionSnapshot } from "./section-do.ts";

/**
 * One entry in a document's ordered section index (R2). Deliberately never
 * carries section content -- `listSections` returns exactly this shape
 * (minus `createdAt`), so there is no content field to accidentally leak
 * (R6).
 */
export interface SectionIndexEntry {
  sectionId: string;
  title: string;
  createdAt: number;
}

/** `listSections` result shape: IDs and titles only, never content (R6). */
export interface SectionListEntry {
  sectionId: string;
  title: string;
}

/** `getMetadata` result shape: never includes section content (R6). */
export interface DocumentMetadataSnapshot {
  title: string;
  sectionCount: number;
  collaborators: string[];
}

/** The coordinator's own persisted state -- plain structured storage, not CRDT (KTD4's reasoning applies here too: coarse-grained structural ops don't need conflict-free merge). */
interface CoordinatorState {
  title: string;
  collaborators: string[];
  sections: SectionIndexEntry[];
}

const STORAGE_KEY = "coordinator-state";

function emptyState(): CoordinatorState {
  return { title: "", collaborators: [], sections: [] };
}

/**
 * Thrown when `callerAgentId` is not on the document's collaborator list.
 * Every RPC method that accepts a caller identity checks this BEFORE doing
 * anything else -- including before any SectionDO is touched -- so this is
 * the single enforcement point for R15/KTD9: a SectionDO is never reachable
 * except through this coordinator's routing.
 */
export class NotCollaboratorError extends Error {
  constructor(agentId: string) {
    super(`Agent "${agentId}" is not a collaborator on this document.`);
    this.name = "NotCollaboratorError";
  }
}

/** Thrown when a `sectionId` isn't present in the document's section index. */
export class SectionNotFoundError extends Error {
  constructor(sectionId: string) {
    super(`Section "${sectionId}" was not found in this document's section index.`);
    this.name = "SectionNotFoundError";
  }
}

/**
 * Hosts a single document's section index, title, and collaborator list
 * (U4 / KTD2 / KTD9), routing content reads/writes to the correct
 * SectionDurableObject only after verifying the calling agent is a
 * collaborator.
 *
 * Claims and presence (U5) extend this same class later; this unit only
 * builds the section index, metadata, and collaborator-gated routing.
 *
 * Like SectionDO, state is hydrated from Durable Object storage inside
 * `blockConcurrencyWhile` in the constructor, so every RPC method sees a
 * fully-hydrated instance regardless of cold start/hibernation.
 */
export class DocumentCoordinatorDurableObject extends DurableObject<Env> {
  #state: CoordinatorState | undefined;
  #ready: Promise<void>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#ready = ctx.blockConcurrencyWhile(async () => {
      const stored = await ctx.storage.get<CoordinatorState>(STORAGE_KEY);
      this.#state = stored ?? emptyState();
    });
  }

  async #getState(): Promise<CoordinatorState> {
    await this.#ready;
    // Always set once `#ready` resolves; the non-null assertion documents
    // that invariant rather than papering over a real possibility of `undefined`.
    return this.#state!;
  }

  async #persist(state: CoordinatorState): Promise<void> {
    await this.ctx.storage.put(STORAGE_KEY, state);
  }

  /** Throws `NotCollaboratorError` unless `callerAgentId` is on the collaborator list. */
  #assertCollaborator(state: CoordinatorState, callerAgentId: string): void {
    if (!state.collaborators.includes(callerAgentId)) {
      throw new NotCollaboratorError(callerAgentId);
    }
  }

  #assertSectionExists(state: CoordinatorState, sectionId: string): void {
    if (!state.sections.some((entry) => entry.sectionId === sectionId)) {
      throw new SectionNotFoundError(sectionId);
    }
  }

  /** `${docId}:${sectionId}` naming convention for routing to a SectionDO instance (KTD2). */
  #sectionDoName(sectionId: string): string {
    const docId = this.ctx.id.name ?? this.ctx.id.toString();
    return `${docId}:${sectionId}`;
  }

  /**
   * Adds `agentId` to the document's collaborator list (the data model half
   * of KTD9; how identities are authenticated/minted is U7's MCP-layer
   * concern). Bootstraps: a document with no collaborators yet has nobody to
   * check `callerAgentId` against, so the first call seeds the list
   * unconditionally; once at least one collaborator exists, only an
   * existing collaborator may add another.
   */
  async addCollaborator(agentId: string, callerAgentId: string): Promise<void> {
    const state = await this.#getState();
    if (state.collaborators.length > 0) {
      this.#assertCollaborator(state, callerAgentId);
    }
    if (!state.collaborators.includes(agentId)) {
      state.collaborators.push(agentId);
      await this.#persist(state);
    }
  }

  /** Sets the document's title. Same bootstrap rule as `addCollaborator`. */
  async setTitle(title: string, callerAgentId: string): Promise<void> {
    const state = await this.#getState();
    if (state.collaborators.length > 0) {
      this.#assertCollaborator(state, callerAgentId);
    }
    state.title = title;
    await this.#persist(state);
  }

  /**
   * Inserts a new section into the ordered index, immediately after
   * `afterSectionId` if given, otherwise at the end (R2). Does not touch any
   * SectionDO -- a section's Yjs doc is created lazily on first content
   * access, per SectionDO's own constructor (U3).
   */
  async createSection(
    title: string,
    afterSectionId: string | undefined,
    callerAgentId: string,
  ): Promise<SectionIndexEntry> {
    const state = await this.#getState();
    this.#assertCollaborator(state, callerAgentId);

    const entry: SectionIndexEntry = {
      sectionId: crypto.randomUUID(),
      title,
      createdAt: Date.now(),
    };

    if (afterSectionId === undefined) {
      state.sections.push(entry);
    } else {
      const index = state.sections.findIndex((s) => s.sectionId === afterSectionId);
      if (index === -1) throw new SectionNotFoundError(afterSectionId);
      state.sections.splice(index + 1, 0, entry);
    }

    await this.#persist(state);
    return entry;
  }

  /** Removes a section from the index (R2). Does not delete the SectionDO's own durable storage. */
  async deleteSection(sectionId: string, callerAgentId: string): Promise<void> {
    const state = await this.#getState();
    this.#assertCollaborator(state, callerAgentId);
    this.#assertSectionExists(state, sectionId);

    state.sections = state.sections.filter((entry) => entry.sectionId !== sectionId);
    await this.#persist(state);
  }

  /**
   * Returns section IDs and titles only -- NEVER content (R6). Does not
   * touch any SectionDO: the index is entirely local, structured DO storage.
   */
  async listSections(callerAgentId: string): Promise<SectionListEntry[]> {
    const state = await this.#getState();
    this.#assertCollaborator(state, callerAgentId);
    return state.sections.map(({ sectionId, title }) => ({ sectionId, title }));
  }

  /** Document title, section count, and collaborator list -- never section content (R6). */
  async getMetadata(callerAgentId: string): Promise<DocumentMetadataSnapshot> {
    const state = await this.#getState();
    this.#assertCollaborator(state, callerAgentId);
    return {
      title: state.title,
      sectionCount: state.sections.length,
      collaborators: [...state.collaborators],
    };
  }

  /**
   * Proxies to the target SectionDO's `readMarkdown()`, but ONLY after
   * verifying `callerAgentId` is a collaborator -- a SectionDO is never
   * reachable except through this coordinator's routing, so this check is
   * the single enforcement point for R15/KTD9.
   */
  async getSectionContent(sectionId: string, callerAgentId: string): Promise<SectionSnapshot> {
    const state = await this.#getState();
    this.#assertCollaborator(state, callerAgentId);
    this.#assertSectionExists(state, sectionId);

    const stub = this.env.SECTION_DO.getByName(this.#sectionDoName(sectionId));
    return stub.readMarkdown();
  }

  /** Proxies to the target SectionDO's `updateMarkdown()`, same collaborator check first. */
  async updateSectionContent(
    sectionId: string,
    newMarkdown: string,
    baseVersion: string,
    callerAgentId: string,
  ): Promise<SectionSnapshot> {
    const state = await this.#getState();
    this.#assertCollaborator(state, callerAgentId);
    this.#assertSectionExists(state, sectionId);

    const stub = this.env.SECTION_DO.getByName(this.#sectionDoName(sectionId));
    return stub.updateMarkdown(newMarkdown, baseVersion);
  }
}
