import { DurableObject } from "cloudflare:workers";
import type { Env } from "../types.ts";

/**
 * Hosts a single document's section index, metadata, collaborator list,
 * claims, and presence, routing content operations to the correct
 * SectionDurableObject.
 *
 * Placeholder for U1 - no structural CRUD, claims, or presence logic yet.
 * Fleshed out in U4/U5.
 */
export class DocumentCoordinatorDurableObject extends DurableObject<Env> {}
