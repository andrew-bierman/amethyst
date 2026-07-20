import { z } from "zod";
import { tenantIdSchema } from "../auth/tenant.ts";
import { identifierSchema } from "../contracts/operations.ts";

export const betaSurfaceSchema = z.enum(["web", "mcp", "rest", "sdk"]);
export type BetaSurface = z.infer<typeof betaSurfaceSchema>;

export const registerBetaExerciseSchema = z
  .object({
    exerciseId: identifierSchema,
    tenantId: tenantIdSchema,
    documentId: identifierSchema,
    leadId: identifierSchema,
    startedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type RegisterBetaExerciseInput = z.infer<typeof registerBetaExerciseSchema>;

export interface BetaContributionEvent {
  id: string;
  event: "beta.contribution_persisted";
  occurredAt: string;
  participantId: string;
  surface: BetaSurface;
  sectionId: string;
  documentRevision: number;
}

export interface BetaExerciseRecord extends RegisterBetaExerciseInput {
  registeredAt: string;
  registeredBy: string;
  events: BetaContributionEvent[];
  /** Diagnostic only; facilitator evidence still decides activation. */
  technicalActivationCandidate: boolean;
}

export const BETA_EXERCISE_LIMIT = 100;
export const BETA_EVENTS_PER_EXERCISE_LIMIT = 10_000;
