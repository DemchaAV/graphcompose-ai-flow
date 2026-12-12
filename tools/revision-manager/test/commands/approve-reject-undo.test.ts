import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { makeTempDir, rmrf } from '../helpers.js';
import { runInit } from '../../src/commands/init.js';
import { runNewRevision } from '../../src/commands/newRevision.js';
import { runApprove } from '../../src/commands/approve.js';
import { runReject } from '../../src/commands/reject.js';
import { runUndo } from '../../src/commands/undo.js';
import { runFail } from '../../src/commands/fail.js';
import { loadProject, saveProject } from '../../src/projectStore.js';
import { listRevisions, loadRevision, saveRevision } from '../../src/revisionStore.js';
import { InvalidTransitionError } from '../../src/transitions.js';
import type { RevisionStatus } from '../../src/types.js';

let cwdBackup: string;
let root: string;
let projectRoot: string;

beforeEach(async () => {
  cwdBackup = process.cwd();
  root = await makeTempDir();
  process.chdir(root);
  await runInit('demo');
  projectRoot = path.join(root, 'demo');
});

afterEach(async () => {
  process.chdir(cwdBackup);
  await rmrf(root);
});

describe('approve / reject / undo', () => {
  it('approve sets status and currentApprovedRevisionId', async () => {
    await runNewRevision(projectRoot, 'first');
    const result = await runApprove(projectRoot);
    expect(result.approved.status).toBe('APPROVED');
    expect(result.superseded).toHaveLength(0);
    const project = await loadProject(projectRoot);
    expect(project.currentApprovedRevisionId).toBe('revision-001');
    expect(project.currentDraftRevisionId).toBeNull();
  });

  it('approving a second revision supersedes the first', async () => {
    await runNewRevision(projectRoot, 'first');
    await runApprove(projectRoot);
    await runNewRevision(projectRoot, 'second');
    const result = await runApprove(projectRoot);
    expect(result.approved.id).toBe('revision-002');
    expect(result.superseded.map((r) => r.id)).toEqual(['revision-001']);
    const first = await loadRevision(projectRoot, 'revision-001');
    expect(first.status).toBe('SUPERSEDED');
    // Supersedure metadata MUST be written so the schema gate is happy
    // without hand-patches. Single-stamp invariant: the predecessor's
    // supersededAt equals the new revision's approvedAt.
    expect(first.supersededBy).toBe('revision-002');
    expect(typeof first.supersededAt).toBe('string');
    expect(new Date(first.supersededAt as string).toString()).not.toBe('Invalid Date');
    expect(first.supersededAt).toBe(result.approved.approvedAt);
    const project = await loadProject(projectRoot);
    expect(project.currentApprovedRevisionId).toBe('revision-002');
  });

  it('reject clears currentDraftRevisionId when matching', async () => {
    await runNewRevision(projectRoot, 'first');
    const r = await runReject(projectRoot);
    expect(r.status).toBe('REJECTED');
    const project = await loadProject(projectRoot);
    expect(project.currentDraftRevisionId).toBeNull();
  });

  it('undo creates a new revision copying the parent body', async () => {
    await runNewRevision(projectRoot, 'first');
    // Add an artifact to revision-001 so undo has something to copy.
    await fs.writeFile(
      path.join(projectRoot, 'revisions', 'revision-001', 'generated-template.java'),
      'class V1 {}\n',
      'utf8',
    );
    await runNewRevision(projectRoot, 'second');
    await fs.writeFile(
      path.join(projectRoot, 'revisions', 'revision-002', 'generated-template.java'),
      'class V2 {}\n',
      'utf8',
    );

    const undone = await runUndo(projectRoot);
    expect(undone.id).toBe('revision-003');
    expect(undone.parentRevisionId).toBe('revision-001');
    expect(undone.status).toBe('DRAFT');
    expect(undone.userRequest).toBe('undo: roll back to revision-001');

    // revision-002 must have been superseded with schema-required metadata
    // matching revision-003, and revision-003 must hold revision-001's body.
    const rev2 = await loadRevision(projectRoot, 'revision-002');
    expect(rev2.status).toBe('SUPERSEDED');
    expect(rev2.supersededBy).toBe(undone.id);
    expect(rev2.supersededAt).toBe(undone.createdAt);
    expect(new Date(rev2.supersededAt as string).toString()).not.toBe('Invalid Date');
    const copiedBody = await fs.readFile(
      path.join(projectRoot, 'revisions', 'revision-003', 'generated-template.java'),
      'utf8',
    );
    expect(copiedBody).toBe('class V1 {}\n');

    const project = await loadProject(projectRoot);
    expect(project.currentDraftRevisionId).toBe('revision-003');
  });

  it('undo refuses when the current draft has no parent', async () => {
    await runNewRevision(projectRoot, 'first');
    await expect(runUndo(projectRoot)).rejects.toThrow(/no parent/);
  });

  it('undo skips render, review, and handoff artifacts, filters artifacts map, and writes fresh user-request.md', async () => {
    await runNewRevision(projectRoot, 'first');
    const rev1Dir = path.join(projectRoot, 'revisions', 'revision-001');
    const sources: Record<string, string> = {
      'generated-template.java': 'class V1 {}\n',
      'cv-data.json': '{"name":"Ada"}\n',
      'asset-request.json': '{"icons":[]}\n',
      'assets-manifest.json': '{"resolved":[]}\n',
      'visual-analysis.json': '{"pages":1}\n',
      'architecture-plan.json': '{"sections":[]}\n',
    };
    const renderArtifacts = [
      'output.pdf',
      'output.png',
      'diff.png',
      'layout-snapshot.json',
      'visual-diff-stats.json',
      'visual-review.json',
      'visual-review.md',
      'handoff.json',
      'render.log',
      'attempts/001/output.png',
    ];
    for (const [rel, body] of Object.entries(sources)) {
      await fs.writeFile(path.join(rev1Dir, rel), body, 'utf8');
    }
    for (const rel of renderArtifacts) {
      await fs.mkdir(path.dirname(path.join(rev1Dir, rel)), { recursive: true });
      await fs.writeFile(path.join(rev1Dir, rel), 'stale', 'utf8');
    }

    const rev1 = await loadRevision(projectRoot, 'revision-001');
    await saveRevision(projectRoot, {
      ...rev1,
      artifacts: {
        userRequest: 'user-request.md',
        template: 'generated-template.java',
        data: 'cv-data.json',
        assetRequest: 'asset-request.json',
        assetsManifest: 'assets-manifest.json',
        visualAnalysis: 'visual-analysis.json',
        architecturePlan: 'architecture-plan.json',
        pdf: 'output.pdf',
        preview: 'output.png',
        layoutSnapshot: 'layout-snapshot.json',
        visualReview: 'visual-review.md',
        visualReviewJson: 'visual-review.json',
        handoff: 'handoff.json',
      },
      pendingArtifacts: [],
    });

    await runNewRevision(projectRoot, 'second broken attempt');
    await fs.writeFile(
      path.join(projectRoot, 'revisions', 'revision-002', 'generated-template.java'),
      'class V2Broken {}\n',
      'utf8',
    );

    const undone = await runUndo(projectRoot);
    const rev3Dir = path.join(projectRoot, 'revisions', undone.id);

    // Source files carried forward from parent.
    for (const [rel, body] of Object.entries(sources)) {
      await expect(fs.readFile(path.join(rev3Dir, rel), 'utf8')).resolves.toBe(body);
    }
    // Render, review, and handoff artifacts excluded from disk.
    for (const rel of renderArtifacts) {
      await expect(fs.access(path.join(rev3Dir, rel))).rejects.toThrow();
    }
    // Fresh user-request.md written and recorded.
    const reqBody = await fs.readFile(path.join(rev3Dir, 'user-request.md'), 'utf8');
    expect(reqBody).toContain('undo: roll back to revision-001');
    expect(reqBody).not.toContain('first');

    // Artifacts map keeps sources and strips render/review/handoff entries.
    expect(undone.artifacts).toEqual({
      userRequest: 'user-request.md',
      template: 'generated-template.java',
      data: 'cv-data.json',
      assetRequest: 'asset-request.json',
      assetsManifest: 'assets-manifest.json',
      visualAnalysis: 'visual-analysis.json',
      architecturePlan: 'architecture-plan.json',
    });
    expect(undone.pendingArtifacts).toEqual(['output.pdf', 'output.png']);
  });

  async function seedRevisionWithStatus(status: Exclude<RevisionStatus, 'DRAFT'>): Promise<string> {
    if (status === 'APPROVED') {
      const rev = await runNewRevision(projectRoot, 'to approve');
      await runApprove(projectRoot, rev.id);
      return rev.id;
    }
    if (status === 'REJECTED') {
      const rev = await runNewRevision(projectRoot, 'to reject');
      await runReject(projectRoot, rev.id);
      return rev.id;
    }
    if (status === 'SUPERSEDED') {
      const first = await runNewRevision(projectRoot, 'first approved');
      await runApprove(projectRoot, first.id);
      const second = await runNewRevision(projectRoot, 'second approved');
      await runApprove(projectRoot, second.id);
      return first.id;
    }
    if (status === 'FAILED') {
      const rev = await runNewRevision(projectRoot, 'to fail');
      await runFail(projectRoot, rev.id, 'compile error', { category: 'BUILD_FAILED' });
      return rev.id;
    }
    // REVERTED: orchestrator tombstone status
    const rev = await runNewRevision(projectRoot, 'to revert');
    await saveRevision(projectRoot, { ...rev, status: 'REVERTED' });
    const proj = await loadProject(projectRoot);
    await saveProject(projectRoot, { ...proj, currentDraftRevisionId: null });
    return rev.id;
  }

  const NON_DRAFT_STATUSES: ReadonlyArray<Exclude<RevisionStatus, 'DRAFT'>> = [
    'APPROVED',
    'REJECTED',
    'SUPERSEDED',
    'FAILED',
    'REVERTED',
  ];

  it.each(NON_DRAFT_STATUSES)(
    'approve refuses %s revisions and leaves on-disk state untouched',
    async (status) => {
      // Keep an existing APPROVED revision in the project when testing non-APPROVED
      // targets to verify that a refused approve never supersedes it.
      if (status !== 'APPROVED' && status !== 'SUPERSEDED') {
        const baseline = await runNewRevision(projectRoot, 'baseline approved');
        await runApprove(projectRoot, baseline.id);
      }

      const targetId = await seedRevisionWithStatus(status);
      const revBefore = await loadRevision(projectRoot, targetId);
      const projBefore = await loadProject(projectRoot);
      const existingApprovedId =
        projBefore.currentApprovedRevisionId && projBefore.currentApprovedRevisionId !== targetId
          ? projBefore.currentApprovedRevisionId
          : null;
      const approvedBefore = existingApprovedId
        ? await loadRevision(projectRoot, existingApprovedId)
        : null;

      await expect(runApprove(projectRoot, targetId)).rejects.toThrow(InvalidTransitionError);
      await expect(runApprove(projectRoot, targetId)).rejects.toThrow(
        new RegExp(`${status} -> APPROVED`),
      );

      expect(await loadRevision(projectRoot, targetId)).toEqual(revBefore);
      expect(await loadProject(projectRoot)).toEqual(projBefore);
      if (existingApprovedId && approvedBefore) {
        expect(await loadRevision(projectRoot, existingApprovedId)).toEqual(approvedBefore);
      }
    },
  );

  it('reject refuses an APPROVED revision and leaves status and currentApprovedRevisionId untouched', async () => {
    await runNewRevision(projectRoot, 'first');
    await runApprove(projectRoot);
    const revBefore = await loadRevision(projectRoot, 'revision-001');
    const projBefore = await loadProject(projectRoot);

    await expect(runReject(projectRoot, 'revision-001')).rejects.toThrow(InvalidTransitionError);
    await expect(runReject(projectRoot, 'revision-001')).rejects.toThrow(/APPROVED/);

    const revAfter = await loadRevision(projectRoot, 'revision-001');
    const projAfter = await loadProject(projectRoot);
    expect(revAfter).toEqual(revBefore);
    expect(revAfter.status).toBe('APPROVED');
    expect(projAfter).toEqual(projBefore);
    expect(projAfter.currentApprovedRevisionId).toBe('revision-001');
  });

  it.each(['REJECTED', 'SUPERSEDED', 'FAILED', 'REVERTED'] as const)(
    'reject refuses terminal %s revisions and leaves on-disk state untouched',
    async (status) => {
      const targetId = await seedRevisionWithStatus(status);
      const revBefore = await loadRevision(projectRoot, targetId);
      const projBefore = await loadProject(projectRoot);

      await expect(runReject(projectRoot, targetId)).rejects.toThrow(InvalidTransitionError);
      await expect(runReject(projectRoot, targetId)).rejects.toThrow(
        new RegExp(`${status} -> REJECTED`),
      );

      expect(await loadRevision(projectRoot, targetId)).toEqual(revBefore);
      expect(await loadProject(projectRoot)).toEqual(projBefore);
    },
  );

  it.each(NON_DRAFT_STATUSES)(
    'undo refuses when currentDraftRevisionId points to a %s revision',
    async (status) => {
      // Ensure the target revision also has a parent so the status check is
      // what rejects the undo, not the missing-parent check.
      await runNewRevision(projectRoot, 'root parent');
      const targetId = await seedRevisionWithStatus(status);
      const proj = await loadProject(projectRoot);
      await saveProject(projectRoot, { ...proj, currentDraftRevisionId: targetId });

      const revBefore = await loadRevision(projectRoot, targetId);
      const projBefore = await loadProject(projectRoot);
      const countBefore = (await listRevisions(projectRoot)).length;

      await expect(runUndo(projectRoot)).rejects.toThrow(InvalidTransitionError);
      await expect(runUndo(projectRoot)).rejects.toThrow(
        new RegExp(`${status} -> SUPERSEDED`),
      );

      expect(await loadRevision(projectRoot, targetId)).toEqual(revBefore);
      expect(await loadProject(projectRoot)).toEqual(projBefore);
      expect((await listRevisions(projectRoot)).length).toBe(countBefore);
    },
  );
});
