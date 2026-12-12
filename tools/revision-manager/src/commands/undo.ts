/**
 * `graphcompose-flow undo` — roll the current DRAFT back to its parent.
 *
 * Validates that the current draft is in DRAFT status, creates a NEW DRAFT
 * revision whose body is a literal copy of the parent's artifacts, and marks
 * the old draft SUPERSEDED with `supersededAt` and `supersededBy` matching
 * the new revision's `createdAt` and `id`. We never delete history; the
 * replaced attempt remains on disk and in the audit trail.
 */

import { loadProject, saveProject, nowIso, touchProject } from '../projectStore.js';
import {
  copyRevisionBody,
  loadRevision,
  nextRevisionId,
  saveRevision,
} from '../revisionStore.js';
import { assertTransition } from '../transitions.js';
import type { Revision } from '../types.js';

export async function runUndo(projectRoot: string): Promise<Revision> {
  const project = await loadProject(projectRoot);
  const draftId = project.currentDraftRevisionId;
  if (!draftId) {
    throw new Error('no current draft to undo. Run new-revision first.');
  }
  const draft = await loadRevision(projectRoot, draftId);
  assertTransition(draft, 'SUPERSEDED', 'undo', {
    allowedFrom: ['DRAFT'],
    hint: 'Only a DRAFT revision can be undone; use revert-approved to start a new draft from the approved revision.',
  });
  const parentId = draft.parentRevisionId;
  if (!parentId) {
    throw new Error(
      `current draft ${draft.id} has no parent — nothing to undo to. Use reject instead.`,
    );
  }
  const parent = await loadRevision(projectRoot, parentId);

  // Pre-compute the replacement id and a single transaction timestamp so the
  // old draft's supersededAt/supersededBy satisfy schemas/revision.schema.json
  // and match the new revision's createdAt/id as one atomic event.
  const newId = await nextRevisionId(projectRoot);
  const stamp = nowIso();

  // Create the new revision before superseding the old draft so a copy failure
  // never leaves the old draft SUPERSEDED with a dangling supersededBy pointer.
  const copied = await copyRevisionBody(projectRoot, parentId, newId);

  const newRevision: Revision = {
    id: newId,
    parentRevisionId: parent.id,
    status: 'DRAFT',
    userRequest: `undo: roll back to ${parent.id}`,
    targetGraphComposeVersion: parent.targetGraphComposeVersion,
    skillPack: parent.skillPack,
    changedComponents: parent.changedComponents ? [...parent.changedComponents] : undefined,
    createdAt: stamp,
    // Preserve the parent's artifact map (we copied the same files).
    artifacts: { ...parent.artifacts },
    pendingArtifacts: parent.pendingArtifacts ? [...parent.pendingArtifacts] : undefined,
  };
  await saveRevision(projectRoot, newRevision);

  // Mark the existing draft as superseded — the audit trail keeps it, and
  // schemas/revision.schema.json requires supersededAt + supersededBy.
  const supersededDraft: Revision = {
    ...draft,
    status: 'SUPERSEDED',
    supersededAt: stamp,
    supersededBy: newId,
  };
  await saveRevision(projectRoot, supersededDraft);

  // Suppress unused-variable lint while making the count visible to tests.
  void copied;

  const updated = touchProject({ ...project, currentDraftRevisionId: newId });
  await saveProject(projectRoot, updated);
  return newRevision;
}
