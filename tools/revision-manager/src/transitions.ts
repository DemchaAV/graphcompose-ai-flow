/**
 * Explicit revision lifecycle transition table and guards.
 *
 * `DRAFT` is the only active working state. `APPROVED` can only move to
 * `SUPERSEDED` (when a newer `DRAFT` is approved). Every other status
 * (`REJECTED`, `SUPERSEDED`, `FAILED`, `REVERTED`) is terminal: history is
 * never rewritten in place.
 *
 * Keeping `FAILED` terminal (rather than allowing `FAILED -> REJECTED`)
 * preserves the forensic `failure` record required by
 * `schemas/revision.schema.json` and keeps failed-revision counts honest.
 */

import type { Revision, RevisionStatus } from './types.js';

export const ALLOWED_TRANSITIONS: Readonly<Record<RevisionStatus, readonly RevisionStatus[]>> =
  Object.freeze({
    DRAFT: Object.freeze(['APPROVED', 'REJECTED', 'SUPERSEDED', 'FAILED', 'REVERTED'] as const),
    APPROVED: Object.freeze(['SUPERSEDED'] as const),
    REJECTED: Object.freeze([] as const),
    SUPERSEDED: Object.freeze([] as const),
    FAILED: Object.freeze([] as const),
    REVERTED: Object.freeze([] as const),
  });

/**
 * Check whether the lifecycle state machine permits moving directly from
 * `from` to `to`. Returns false for unknown/corrupted status values as well.
 */
export function canTransition(from: RevisionStatus, to: RevisionStatus): boolean {
  if (!Object.prototype.hasOwnProperty.call(ALLOWED_TRANSITIONS, from)) {
    return false;
  }
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export class InvalidTransitionError extends Error {
  readonly revisionId: string;
  readonly from: RevisionStatus;
  readonly to: RevisionStatus;
  readonly command: string;

  constructor(
    revisionId: string,
    from: RevisionStatus,
    to: RevisionStatus,
    command: string,
    hint?: string,
  ) {
    const base = `cannot ${command} revision ${revisionId}: status is ${from} (${from} -> ${to} is not allowed for ${command})`;
    super(hint ? `${base}. ${hint}` : base);
    this.name = 'InvalidTransitionError';
    this.revisionId = revisionId;
    this.from = from;
    this.to = to;
    this.command = command;
  }
}

export interface TransitionGuardOptions {
  /**
   * Optional command-specific restriction on the allowed source statuses
   * (for example, `undo` only accepts `DRAFT -> SUPERSEDED`, never
   * `APPROVED -> SUPERSEDED`).
   */
  allowedFrom?: readonly RevisionStatus[];
  /** Actionable follow-up sentence appended to the error message. */
  hint?: string;
}

/**
 * Assert that `revision` may transition to `to` under `command`.
 * Throws `InvalidTransitionError` without mutating any state when invalid.
 */
export function assertTransition(
  revision: Pick<Revision, 'id' | 'status'>,
  to: RevisionStatus,
  command: string,
  options: TransitionGuardOptions = {},
): void {
  const from = revision.status;
  const graphAllows = canTransition(from, to);
  const commandAllows = options.allowedFrom ? options.allowedFrom.includes(from) : true;
  if (!graphAllows || !commandAllows) {
    throw new InvalidTransitionError(revision.id, from, to, command, options.hint);
  }
}
