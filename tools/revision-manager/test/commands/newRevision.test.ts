import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { makeTempDir, rmrf } from '../helpers.js';
import { runInit } from '../../src/commands/init.js';
import { isRenderArtifact, runNewRevision } from '../../src/commands/newRevision.js';
import { loadProject } from '../../src/projectStore.js';
import {
  InvalidRevisionIdError,
  RevisionNotFoundError,
  listRevisions,
  loadRevision,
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

describe('new-revision', () => {
  it('creates revision-001 on a fresh project with no parent', async () => {
    const rev = await runNewRevision(projectRoot, 'first draft');
    expect(rev.id).toBe('revision-001');
    expect(rev.parentRevisionId).toBeNull();
    expect(rev.status).toBe('DRAFT');
    expect(rev.userRequest).toBe('first draft');
    const userReq = await fs.readFile(
      path.join(projectRoot, 'revisions', 'revision-001', 'user-request.md'),
      'utf8',
    );
    expect(userReq).toContain('first draft');
    const project = await loadProject(projectRoot);
    expect(project.currentDraftRevisionId).toBe('revision-001');
  });

  it('uses currentDraft as the parent for revision-002', async () => {
    await runNewRevision(projectRoot, 'first');
    const rev2 = await runNewRevision(projectRoot, 'second');
    expect(rev2.id).toBe('revision-002');
    expect(rev2.parentRevisionId).toBe('revision-001');
    const project = await loadProject(projectRoot);
    expect(project.currentDraftRevisionId).toBe('revision-002');
  });

  it('honours --base when provided', async () => {
    await runNewRevision(projectRoot, 'first');
    await runNewRevision(projectRoot, 'second');
    const rev3 = await runNewRevision(projectRoot, 'third', { base: 'revision-001' });
    expect(rev3.parentRevisionId).toBe('revision-001');
  });

  it("carries the parent's sources forward and leaves its render and review behind", async () => {
    const first = await runNewRevision(projectRoot, 'first');
    expect(first.copiedFiles).toEqual([]);
    const dir = path.join(projectRoot, 'revisions', 'revision-001');

    // What a pass authors…
    const sources: Record<string, string> = {
      'GeneratedCvTemplate.java': 'class GeneratedCvTemplate {}',
      'cv-data.json': '{"name":"A"}',
      'cv-data.overflow.json': '{"name":"B"}',
      'asset-request.json': '{}',
      'assets-manifest.json': '{}',
      'assets/icons/mail.svg': '<svg/>',
      'visual-analysis.json': '{}',
      'architecture-plan.json': '{}',
      'data-schema.md': '# schema',
    };
    // …and what the render and the review write.
    const artifacts = [
      'output.pdf',
      'output.png',
      'output-debug.pdf',
      'output-page-2.png',
      'output-overflow.pdf',
      'diff.png',
      'diff-page-2.png',
      'reference-scaled.png',
      'layout-snapshot.json',
      'visual-diff-stats.json',
      'region-diff-stats.json',
      'visual-review.json',
      'visual-review.md',
      'visual-review-classification.md',
      'evidence.json',
      'skill-validation-report.md',
      'render.log',
      'attempts/001/output.png',
      'attempts.json',
      'human-report.json',
      'quality-waiver.json',
      'harness-focus.json',
      'handoff.json',
    ];
    for (const [rel, body] of Object.entries(sources)) {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, rel), body, 'utf8');
    }
    for (const rel of artifacts) {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, rel), 'x', 'utf8');
    }

    const second = await runNewRevision(projectRoot, 'second');
    const copied = second.copiedFiles.map((f) => f.replace(/\\/g, '/')).sort();
    expect(copied).toEqual(Object.keys(sources).sort());

    const next = path.join(projectRoot, 'revisions', 'revision-002');
    for (const rel of Object.keys(sources)) {
      await expect(fs.readFile(path.join(next, rel), 'utf8')).resolves.toBe(sources[rel]);
    }
    for (const rel of artifacts) {
      await expect(fs.access(path.join(next, rel))).rejects.toThrow();
    }
    // The attempts directory itself is skipped, not created empty.
    await expect(fs.access(path.join(next, 'attempts'))).rejects.toThrow();
    // The child writes its own request and metadata rather than inheriting them.
    const req = await fs.readFile(path.join(next, 'user-request.md'), 'utf8');
    expect(req).toContain('second');
    expect(req).not.toContain('first');
    expect(second.parentRevisionId).toBe('revision-001');
  });

  it("--report writes the user's words to human-report.json, with a stable id, and does not carry it forward", async () => {
    await runNewRevision(projectRoot, 'first');
    const second = await runNewRevision(projectRoot, 'the timeline looks wrong', {
      report: 'Кольцо таймлайна должно закрывать рельс, а не пропускать его сквозь себя',
    });
    const file = path.join(projectRoot, 'revisions', second.id, 'human-report.json');
    const report = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(report.id).toBe('reported-кольцо-таймлайна-должно-закрывать-рельс-а');
    expect(report.quote).toContain('Кольцо таймлайна');
    expect(report.addressed).toBe(false);

    const explicit = await runNewRevision(projectRoot, 'again', {
      report: 'the rail overshoots',
      reportId: 'timeline-rail-overshoot',
    });
    const again = JSON.parse(
      await fs.readFile(path.join(projectRoot, 'revisions', explicit.id, 'human-report.json'), 'utf8'),
    );
    expect(again.id).toBe('timeline-rail-overshoot');

    const fourth = await runNewRevision(projectRoot, 'no report this time');
    await expect(
      fs.access(path.join(projectRoot, 'revisions', fourth.id, 'human-report.json')),
    ).rejects.toThrow();
  });

  it('--empty starts from a bare folder', async () => {
    await runNewRevision(projectRoot, 'first');
    await fs.writeFile(
      path.join(projectRoot, 'revisions', 'revision-001', 'cv-data.json'),
      '{}',
      'utf8',
    );
    const second = await runNewRevision(projectRoot, 'second', { empty: true });
    expect(second.copiedFiles).toEqual([]);
    await expect(
      fs.access(path.join(projectRoot, 'revisions', 'revision-002', 'cv-data.json')),
    ).rejects.toThrow();
  });

  it('rejects a nonexistent --base revision without creating directories or mutating template-project.json', async () => {
    await runNewRevision(projectRoot, 'first');
    const projBefore = await loadProject(projectRoot);
    const revsBefore = await listRevisions(projectRoot);
    const dirEntriesBefore = await fs.readdir(path.join(projectRoot, 'revisions'));

    await expect(
      runNewRevision(projectRoot, 'bad base', { base: 'revision-999' }),
    ).rejects.toThrow(RevisionNotFoundError);

    expect(await loadProject(projectRoot)).toEqual(projBefore);
    expect(await listRevisions(projectRoot)).toEqual(revsBefore);
    expect(await fs.readdir(path.join(projectRoot, 'revisions'))).toEqual(dirEntriesBefore);
  });

  it.each([
    '../other',
    '..\\other',
    'revision-001/../../etc',
    'revision-1',
    'revision-001/sub',
    'not-a-revision',
    '',
  ])(
    'rejects malformed or path-traversal --base "%s" without side effects',
    async (badBase) => {
      await runNewRevision(projectRoot, 'first');
      const projBefore = await loadProject(projectRoot);
      const dirEntriesBefore = await fs.readdir(path.join(projectRoot, 'revisions'));

      await expect(
        runNewRevision(projectRoot, 'traversal attempt', { base: badBase }),
      ).rejects.toThrow(InvalidRevisionIdError);

      expect(await loadProject(projectRoot)).toEqual(projBefore);
      expect(await fs.readdir(path.join(projectRoot, 'revisions'))).toEqual(dirEntriesBefore);
    },
  );

  it('serializes concurrent runNewRevision calls into distinct sequential IDs', async () => {
    const [a, b, c] = await Promise.all([
      runNewRevision(projectRoot, 'concurrent A'),
      runNewRevision(projectRoot, 'concurrent B'),
      runNewRevision(projectRoot, 'concurrent C'),
    ]);

    const ids = [a.id, b.id, c.id].sort();
    expect(ids).toEqual(['revision-001', 'revision-002', 'revision-003']);

    // All three exist on disk with valid metadata and distinct requests.
    const onDisk = await listRevisions(projectRoot);
    expect(onDisk.map((r) => r.id)).toEqual(['revision-001', 'revision-002', 'revision-003']);
    expect(onDisk.map((r) => r.userRequest).sort()).toEqual([
      'concurrent A',
      'concurrent B',
      'concurrent C',
    ]);
    // Revision-002 and revision-003 chain off their predecessor.
    expect((await loadRevision(projectRoot, 'revision-001')).parentRevisionId).toBeNull();
    expect((await loadRevision(projectRoot, 'revision-002')).parentRevisionId).toBe('revision-001');
    expect((await loadRevision(projectRoot, 'revision-003')).parentRevisionId).toBe('revision-002');

    const project = await loadProject(projectRoot);
    expect(project.currentDraftRevisionId).toBe('revision-003');
    // Lock file cleaned up.
    await expect(fs.access(path.join(projectRoot, REVISION_LOCK_FILE))).rejects.toThrow();
  });

  it('recognizes handoff.json and normalized relative paths in isRenderArtifact', () => {
    expect(isRenderArtifact('handoff.json')).toBe(true);
    expect(isRenderArtifact('./handoff.json')).toBe(true);
    expect(isRenderArtifact('././handoff.json')).toBe(true);
    expect(isRenderArtifact('visual-review.json')).toBe(true);
    expect(isRenderArtifact('attempts')).toBe(true);
    expect(isRenderArtifact('attempts\\001\\output.png')).toBe(true);
    expect(isRenderArtifact('GeneratedCvTemplate.java')).toBe(false);
    expect(isRenderArtifact('cv-data.json')).toBe(false);
  });
});
