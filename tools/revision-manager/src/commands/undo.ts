/**
 * `graphcompose-flow undo` — roll the current DRAFT back to its parent.
 *
 * Validates that the current draft is in DRAFT status, creates a NEW DRAFT
 * revision carrying the parent's source files forward (skipping render, review,
 * and handoff artifacts), writes a fresh `user-request.md`, and marks the old
 * draft SUPERSEDED with `supersededAt` and `supersededBy` matching the new
 * revision's `createdAt` and `id`. We never delete history; the replaced
 * attempt remains on disk and in the audit trail.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  assertProjectExists,
  loadProject,
  saveProject,
  nowIso,
  touchProject,
} from '../projectStore.js';
import {
  copyRevisionBody,
  loadRevision,
  nextRevisionId,
  saveRevision,
} from '../revisionStore.js';
import { revisionDirPath } from '../paths.js';
import { withProjectRevisionLock } from '../lock.js';
import { assertTransition } from '../transitions.js';
import {
  buildUserRequestBody,
  filterSourceArtifacts,
  isRenderArtifact,
} from './newRevision.js';
import type { Revision } from '../types.js';

export async function runUndo(projectRoot: string): Promise<Revision> {
  await assertProjectExists(projectRoot);
  return withProjectRevisionLock(projectRoot, async () => {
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
    const userRequest = `undo: roll back to ${parent.id}`;

    // Create the new revision before superseding the old draft so a copy failure
    // never leaves the old draft SUPERSEDED with a dangling supersededBy pointer.
    // Skip render/review/handoff artifacts so the fresh DRAFT is immediately renderable.
    await copyRevisionBody(projectRoot, parentId, newId, { skip: isRenderArtifact });
    await fs.writeFile(
      path.join(revisionDirPath(projectRoot, newId), 'user-request.md'),
      buildUserRequestBody(userRequest),
      'utf8',
    );

    const newRevision: Revision = {
      id: newId,
      parentRevisionId: parent.id,
      status: 'DRAFT',
      userRequest,
      targetGraphComposeVersion: parent.targetGraphComposeVersion,
      skillPack: parent.skillPack,
      changedComponents: parent.changedComponents ? [...parent.changedComponents] : undefined,
      createdAt: stamp,
      artifacts: {
        ...filterSourceArtifacts(parent.artifacts),
        userRequest: 'user-request.md',
      },
      pendingArtifacts: ['output.pdf', 'output.png'],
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

    const updated = touchProject({ ...project, currentDraftRevisionId: newId });
    await saveProject(projectRoot, updated);
    return newRevision;
  });
}
