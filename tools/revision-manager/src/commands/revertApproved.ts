/**
 * `graphcompose-flow revert-approved` — start a fresh DRAFT from the current
 * APPROVED revision, carrying its source files forward and leaving render,
 * review, and handoff artifacts behind.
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
import {
  buildUserRequestBody,
  filterSourceArtifacts,
  isRenderArtifact,
} from './newRevision.js';
import type { Revision } from '../types.js';

export async function runRevertApproved(projectRoot: string): Promise<Revision> {
  await assertProjectExists(projectRoot);
  return withProjectRevisionLock(projectRoot, async () => {
    const project = await loadProject(projectRoot);
    const approvedId = project.currentApprovedRevisionId;
    if (!approvedId) {
      throw new Error('no approved revision to revert to. Approve a revision first.');
    }
    const approved = await loadRevision(projectRoot, approvedId);

    const newId = await nextRevisionId(projectRoot);
    const userRequest = `revert-approved: restart from ${approved.id}`;

    await copyRevisionBody(projectRoot, approvedId, newId, { skip: isRenderArtifact });
    await fs.writeFile(
      path.join(revisionDirPath(projectRoot, newId), 'user-request.md'),
      buildUserRequestBody(userRequest),
      'utf8',
    );

    const newRevision: Revision = {
      id: newId,
      parentRevisionId: approved.id,
      status: 'DRAFT',
      userRequest,
      targetGraphComposeVersion: approved.targetGraphComposeVersion,
      skillPack: approved.skillPack,
      changedComponents: approved.changedComponents ? [...approved.changedComponents] : undefined,
      createdAt: nowIso(),
      artifacts: {
        ...filterSourceArtifacts(approved.artifacts),
        userRequest: 'user-request.md',
      },
      pendingArtifacts: ['output.pdf', 'output.png'],
    };
    await saveRevision(projectRoot, newRevision);

    const updated = touchProject({ ...project, currentDraftRevisionId: newId });
    await saveProject(projectRoot, updated);
    return newRevision;
  });
}
