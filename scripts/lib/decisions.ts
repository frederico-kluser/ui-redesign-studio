/**
 * decisions.json — the only human-authored state in the pipeline.
 *
 * Written atomically by the review server, read by the handoff builder. Because
 * its notes flow into code instructions (an indirect prompt-injection vector),
 * the server validates shape and length before persisting anything.
 */

import { existsSync } from 'node:fs';
import { VARIANTS, type VariantId } from './prompt.ts';
import type { Manifest, ScreenRecord } from './manifest.ts';
import { readJson, writeJsonAtomic } from './paths.ts';

export const DECISIONS_SCHEMA_VERSION = 1;

export type DecisionValue = 'pending' | 'approved' | 'cancelled';

export interface ScreenDecision {
  decision: DecisionValue;
  variant?: VariantId;
  note?: string;
  updatedAt: string;
}

export interface DecisionsFile {
  schemaVersion: number;
  sessionId?: string;
  status: 'in-review' | 'completed';
  updatedAt: string;
  screens: Record<string, ScreenDecision>;
}

export function emptyDecisions(): DecisionsFile {
  return {
    schemaVersion: DECISIONS_SCHEMA_VERSION,
    status: 'in-review',
    updatedAt: new Date().toISOString(),
    screens: {},
  };
}

export function loadDecisions(file: string): DecisionsFile {
  if (!existsSync(file)) return emptyDecisions();
  const raw = readJson<DecisionsFile>(file);
  if (!raw || typeof raw !== 'object' || typeof raw.screens !== 'object') {
    throw new Error(`invalid decisions file: ${file}`);
  }
  return {
    schemaVersion: DECISIONS_SCHEMA_VERSION,
    ...(typeof raw.sessionId === 'string' ? { sessionId: raw.sessionId } : {}),
    status: raw.status === 'completed' ? 'completed' : 'in-review',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
    screens: raw.screens,
  };
}

export function saveDecisions(file: string, decisions: DecisionsFile): void {
  writeJsonAtomic(file, { ...decisions, updatedAt: new Date().toISOString() });
}

export interface DecisionInput {
  screenId: string;
  decision: DecisionValue;
  variant?: VariantId;
  note?: string;
}

const MAX_NOTE = 600;

export function validateDecisionInput(input: unknown): DecisionInput {
  if (!input || typeof input !== 'object') throw new Error('decision payload must be an object');
  const raw = input as Record<string, unknown>;
  if (typeof raw.screenId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(raw.screenId)) {
    throw new Error('screenId must be a slug');
  }
  if (raw.decision !== 'approved' && raw.decision !== 'cancelled' && raw.decision !== 'pending') {
    throw new Error('decision must be approved, cancelled or pending');
  }
  let variant: VariantId | undefined;
  if (raw.decision === 'approved') {
    if (typeof raw.variant !== 'string' || !VARIANTS.includes(raw.variant as VariantId)) {
      throw new Error('an approved decision requires variant A, B or C');
    }
    variant = raw.variant as VariantId;
  }
  let note: string | undefined;
  if (raw.note !== undefined && raw.note !== null) {
    if (typeof raw.note !== 'string') throw new Error('note must be a string');
    note = raw.note.trim().slice(0, MAX_NOTE);
  }
  return {
    screenId: raw.screenId,
    decision: raw.decision,
    ...(variant ? { variant } : {}),
    ...(note ? { note } : {}),
  };
}

export interface DecisionSummary {
  approved: number;
  cancelled: number;
  pending: number;
  total: number;
  completed: boolean;
}

export function summarizeDecisions(manifest: Manifest, decisions: DecisionsFile): DecisionSummary {
  let approved = 0;
  let cancelled = 0;
  let pending = 0;
  for (const screen of manifest.screens) {
    const decision = decisions.screens[screen.id]?.decision;
    if (decision === 'approved') approved += 1;
    else if (decision === 'cancelled') cancelled += 1;
    else pending += 1;
  }
  return { approved, cancelled, pending, total: manifest.screens.length, completed: decisions.status === 'completed' };
}

export function approvedScreens(manifest: Manifest, decisions: DecisionsFile): { screen: ScreenRecord; decision: ScreenDecision }[] {
  const out: { screen: ScreenRecord; decision: ScreenDecision }[] = [];
  for (const screen of manifest.screens) {
    const decision = decisions.screens[screen.id];
    if (decision?.decision === 'approved' && decision.variant) out.push({ screen, decision });
  }
  return out;
}
