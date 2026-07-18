import { DurableObject } from "cloudflare:workers";
import type { Env } from "../types.ts";

/**
 * Hosts a single document section's Yjs doc.
 *
 * Placeholder for U1 - no CRDT or persistence logic yet. Fleshed out in U3.
 */
export class SectionDurableObject extends DurableObject<Env> {}
