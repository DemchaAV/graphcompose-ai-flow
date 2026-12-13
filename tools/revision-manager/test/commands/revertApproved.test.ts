import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { makeTempDir, rmrf } from '../helpers.js';
import { runInit } from '../../src/commands/init.js';
import { runNewRevision } from '../../src/commands/newRevision.js';
import { runApprove } from '../../src/commands/approve.js';
import { runRevertApproved } from '../../src/commands/revertApproved.js';
import { runRestoreComponent } from '../../src/commands/restoreComponent.js';
import { loadProject } from '../../src/projectStore.js';
import {
  InvalidRevisionIdError,
  RevisionNotFoundError,
  listRevisions,
  loadRevision,
  saveRevision,
} from '../../src/revisionStore.js';
import { REVISION_LOCK_FILE } from '../../src/lock.js';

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

describe('revert-approved', () => {
  it('refuses when no revision has been approved yet', async () => {
    await runNewRevision(projectRoot, 'unapproved draft');
    await expect(runRevertApproved(projectRoot)).rejects.toThrow(/no approved revision/);
  });

  it('creates a clean renderable DRAFT from APPROVED, skipping render/review/handoff artifacts', async () => {
    await runNewRevision(projectRoot, 'initial approved baseline');
    const rev1Dir = path.join(projectRoot, 'revisions', 'revision-001');

    const sources: Record<string, string> = {
      'generated-template.java': 'class ApprovedV1 {}\n',
      'cv-data.json': '{"name":"Grace"}\n',
      'asset-request.json': '{"icons":["mail"]}\n',
      'assets-manifest.json': '{"resolved":["mail.svg"]}\n',
      'assets/icons/mail.svg': '<svg/>\n',
      'visual-analysis.json': '{"pages":1}\n',
      'architecture-plan.json': '{"regions":["Header"]}\n',
    };
    const renderArtifacts = [
      'output.pdf',
      'output.png',
      'output-debug.pdf',
      'diff.png',
      'layout-snapshot.json',
      'visual-diff-stats.json',
      'visual-review.json',
      'visual-review.md',
      'handoff.json',
      'render.log',
      'attempts.json',
      'attempts/001/output.png',
    ];

    for (const [rel, body] of Object.entries(sources)) {
      await fs.mkdir(path.dirname(path.join(rev1Dir, rel)), { recursive: true });
      await fs.writeFile(path.join(rev1Dir, rel), body, 'utf8');
    }
    for (const rel of renderArtifacts) {
      await fs.mkdir(path.dirname(path.join(rev1Dir, rel)), { recursive: true });
      await fs.writeFile(path.join(rev1Dir, rel), 'stale-render', 'utf8');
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

    await runApprove(projectRoot, 'revision-001');
    // Create an intervening bad draft to verify existing draft behavior is preserved.
    await runNewRevision(projectRoot, 'broken draft');

    const reverted = await runRevertApproved(projectRoot);
    expect(reverted.id).toBe('revision-003');
    expect(reverted.parentRevisionId).toBe('revision-001');
    expect(reverted.status).toBe('DRAFT');
    expect(reverted.userRequest).toBe('revert-approved: restart from revision-001');

    const rev3Dir = path.join(projectRoot, 'revisions', reverted.id);
    for (const [rel, body] of Object.entries(sources)) {
      await expect(fs.readFile(path.join(rev3Dir, rel), 'utf8')).resolves.toBe(body);
    }
    for (const rel of renderArtifacts) {
      await expect(fs.access(path.join(rev3Dir, rel))).rejects.toThrow();
    }

    const userReq = await fs.readFile(path.join(rev3Dir, 'user-request.md'), 'utf8');
    expect(userReq).toContain('revert-approved: restart from revision-001');
    expect(userReq).not.toContain('initial approved baseline');

    expect(reverted.artifacts).toEqual({
      userRequest: 'user-request.md',
      template: 'generated-template.java',
      data: 'cv-data.json',
      assetRequest: 'asset-request.json',
      assetsManifest: 'assets-manifest.json',
      visualAnalysis: 'visual-analysis.json',
      architecturePlan: 'architecture-plan.json',
    });
    expect(reverted.pendingArtifacts).toEqual(['output.pdf', 'output.png']);

    const project = await loadProject(projectRoot);
    expect(project.currentApprovedRevisionId).toBe('revision-001');
    expect(project.currentDraftRevisionId).toBe('revision-003');
    expect((await loadRevision(projectRoot, 'revision-001')).status).toBe('APPROVED');
  });

  it('serializes concurrent revert-approved invocations into distinct sequential IDs', async () => {
    await runNewRevision(projectRoot, 'baseline');
    await runApprove(projectRoot, 'revision-001');

    const [a, b] = await Promise.all([
      runRevertApproved(projectRoot),
      runRevertApproved(projectRoot),
    ]);
    expect([a.id, b.id].sort()).toEqual(['revision-002', 'revision-003']);
    const project = await loadProject(projectRoot);
    expect(project.currentDraftRevisionId).toBe('revision-003');
    await expect(fs.access(path.join(projectRoot, REVISION_LOCK_FILE))).rejects.toThrow();
  });
});

describe('restore-component hygiene', () => {
  // restore-component splices one method, so the fixtures carry the restored
  // method; everything else in the template is the same in both revisions.
  const GOOD_TEMPLATE = 'class T {\n    void renderHeader() { good(); }\n}\n';
  const BAD_TEMPLATE = 'class T {\n    void renderHeader() { bad(); }\n}\n';

  it('strips render, review, and handoff artifacts and writes fresh user-request.md', async () => {
    await runNewRevision(projectRoot, 'baseline');
    const rev1Dir = path.join(projectRoot, 'revisions', 'revision-001');
    await fs.writeFile(path.join(rev1Dir, 'generated-template.java'), GOOD_TEMPLATE, 'utf8');
    await fs.writeFile(path.join(rev1Dir, 'architecture-plan.md'), '# good plan\n', 'utf8');
    await fs.writeFile(path.join(rev1Dir, 'layout-snapshot.json'), '{"old":true}', 'utf8');
    await fs.writeFile(path.join(rev1Dir, 'visual-review.md'), '# old review', 'utf8');
    await fs.writeFile(path.join(rev1Dir, 'visual-review.json'), '{"verdict":"REVISE"}', 'utf8');
    await fs.writeFile(path.join(rev1Dir, 'handoff.json'), '{"validated":true}', 'utf8');
    const rev1 = await loadRevision(projectRoot, 'revision-001');
    await saveRevision(projectRoot, {
      ...rev1,
      artifacts: {
        userRequest: 'user-request.md',
        template: 'generated-template.java',
        architecturePlan: 'architecture-plan.md',
        layoutSnapshot: 'layout-snapshot.json',
        visualReview: 'visual-review.md',
        visualReviewJson: 'visual-review.json',
        handoff: 'handoff.json',
      },
      pendingArtifacts: [],
    });

    await runNewRevision(projectRoot, 'edited header');
    const rev2Dir = path.join(projectRoot, 'revisions', 'revision-002');
    await fs.writeFile(path.join(rev2Dir, 'generated-template.java'), BAD_TEMPLATE, 'utf8');
    await fs.writeFile(path.join(rev2Dir, 'architecture-plan.md'), '# draft plan\n', 'utf8');
    await fs.writeFile(path.join(rev2Dir, 'cv-data.json'), '{"name":"KeepMe"}\n', 'utf8');
    await fs.writeFile(path.join(rev2Dir, 'output.png'), 'stale-png', 'utf8');
    await fs.writeFile(path.join(rev2Dir, 'visual-review.json'), '{"verdict":"REVISE"}', 'utf8');
    await fs.writeFile(path.join(rev2Dir, 'layout-snapshot.json'), '{"draft":true}', 'utf8');
    await fs.writeFile(path.join(rev2Dir, 'handoff.json'), '{"validated":true}', 'utf8');
    const rev2 = await loadRevision(projectRoot, 'revision-002');
    await saveRevision(projectRoot, {
      ...rev2,
      changedComponents: ['Header'],
      artifacts: {
        userRequest: 'user-request.md',
        template: 'generated-template.java',
        data: 'cv-data.json',
        preview: 'output.png',
        layoutSnapshot: 'layout-snapshot.json',
        visualReviewJson: 'visual-review.json',
        handoff: 'handoff.json',
      },
      pendingArtifacts: [],
    });

    const restored = await runRestoreComponent(projectRoot, 'Header', { from: 'revision-001' });
    const rev3Dir = path.join(projectRoot, 'revisions', restored.id);

    await expect(fs.readFile(path.join(rev3Dir, 'generated-template.java'), 'utf8')).resolves.toBe(
      GOOD_TEMPLATE,
    );
    await expect(fs.readFile(path.join(rev3Dir, 'architecture-plan.md'), 'utf8')).resolves.toBe(
      '# draft plan\n',
    );
    await expect(fs.readFile(path.join(rev3Dir, 'cv-data.json'), 'utf8')).resolves.toBe(
      '{"name":"KeepMe"}\n',
    );
    for (const forbidden of [
      'output.png',
      'layout-snapshot.json',
      'visual-review.md',
      'visual-review.json',
      'handoff.json',
    ]) {
      await expect(fs.access(path.join(rev3Dir, forbidden))).rejects.toThrow();
    }

    const req = await fs.readFile(path.join(rev3Dir, 'user-request.md'), 'utf8');
    expect(req).toContain('restore-component Header --from revision-001');
    expect(restored.artifacts).toEqual({
      userRequest: 'user-request.md',
      template: 'generated-template.java',
      data: 'cv-data.json',
    });
    expect(restored.pendingArtifacts).toEqual(['output.pdf', 'output.png']);
  });

  it('rejects malformed --from revision ids', async () => {
    await runNewRevision(projectRoot, 'draft');
    await expect(
      runRestoreComponent(projectRoot, 'Header', { from: '../revision-001' }),
    ).rejects.toThrow(InvalidRevisionIdError);
  });

  it('rejects nonexistent valid-format --from without side effects', async () => {
    await runNewRevision(projectRoot, 'draft');
    const rev1 = await loadRevision(projectRoot, 'revision-001');
    await saveRevision(projectRoot, { ...rev1, changedComponents: ['Header'] });
    const projBefore = await loadProject(projectRoot);
    const revsBefore = await listRevisions(projectRoot);

    await expect(
      runRestoreComponent(projectRoot, 'Header', { from: 'revision-999' }),
    ).rejects.toThrow(RevisionNotFoundError);

    expect(await loadProject(projectRoot)).toEqual(projBefore);
    expect(await listRevisions(projectRoot)).toEqual(revsBefore);
    await expect(fs.access(path.join(projectRoot, REVISION_LOCK_FILE))).rejects.toThrow();
  });
});
