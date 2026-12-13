import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { makeTempDir, rmrf } from '../helpers.js';
import { runInit } from '../../src/commands/init.js';
import { runNewRevision } from '../../src/commands/newRevision.js';
import { runRestoreComponent } from '../../src/commands/restoreComponent.js';
import { loadProject, saveProject } from '../../src/projectStore.js';
import {
  InvalidRevisionIdError,
  RevisionNotFoundError,
  canonicalTemplateFilename,
  isSafeSingleJavaFilename,
  listRevisions,
  loadRevision,
  resolveRevisionTemplate,
  saveRevision,
} from '../../src/revisionStore.js';
import { JavaMethodRestoreError } from '../../src/javaMethodRestore.js';
import { REVISION_LOCK_FILE } from '../../src/lock.js';

let cwdBackup: string;
let root: string;
let projectRoot: string;

function sampleTemplate(opts: {
  className?: string;
  headerBody: string;
  footerBody: string;
  workExpBody?: string;
  constant?: string;
}): string {
  const cls = opts.className ?? 'GeneratedCvTemplate';
  const lines = [
    'package com.example.cv;',
    '',
    `public final class ${cls} {`,
    `    private static final double MARGIN = ${opts.constant ?? '20.0'};`,
    '',
    '    /** Header section. */',
    '    private void renderHeader() {',
    `        ${opts.headerBody}`,
    '    }',
    '',
    '    private void renderWorkExperience() {',
    `        ${opts.workExpBody ?? 'System.out.println("exp-default");'}`,
    '    }',
    '',
    '    private void renderFooter() {',
    `        ${opts.footerBody}`,
    '    }',
    '}',
    '',
  ];
  return lines.join('\n');
}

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

describe('template filename helpers', () => {
  it('validates safe single Java filenames and rejects traversal/separators', () => {
    expect(isSafeSingleJavaFilename('GeneratedCvTemplate.java')).toBe(true);
    expect(isSafeSingleJavaFilename('generated-template.java')).toBe(true);
    expect(isSafeSingleJavaFilename('../Evil.java')).toBe(false);
    expect(isSafeSingleJavaFilename('sub/Template.java')).toBe(false);
    expect(isSafeSingleJavaFilename('sub\\Template.java')).toBe(false);
    expect(isSafeSingleJavaFilename('foo..bar.java')).toBe(false);
    expect(isSafeSingleJavaFilename('C:Evil.java')).toBe(false);
    expect(isSafeSingleJavaFilename('Evil.java:stream.java')).toBe(false);
    expect(isSafeSingleJavaFilename('Evil\0.java')).toBe(false);
    expect(isSafeSingleJavaFilename('.java')).toBe(false);
    expect(isSafeSingleJavaFilename('notes.txt')).toBe(false);
    expect(isSafeSingleJavaFilename('')).toBe(false);
  });

  it('derives canonical <SimpleClassName>.java from simple and FQCN templateClass values', () => {
    expect(canonicalTemplateFilename('InvoiceTemplate')).toBe('InvoiceTemplate.java');
    expect(canonicalTemplateFilename('com.demcha.examples.cv.GeneratedCvTemplate')).toBe(
      'GeneratedCvTemplate.java',
    );
    expect(canonicalTemplateFilename('  com.example.MyTemplate  ')).toBe('MyTemplate.java');
    expect(canonicalTemplateFilename('../Evil')).toBeNull();
    expect(canonicalTemplateFilename('com.example/Evil')).toBeNull();
    expect(canonicalTemplateFilename('com.example..Evil')).toBeNull();
    expect(canonicalTemplateFilename('')).toBeNull();
    expect(canonicalTemplateFilename(undefined)).toBeNull();
  });
});

describe('restore-component', () => {
  it('resolves a revision template as templateClass, then artifacts.template, then generated-template.java', async () => {
    await runNewRevision(projectRoot, 'v1');
    const revDir = path.join(projectRoot, 'revisions', 'revision-001');
    const withClass = { render: { templateClass: 'com.example.CanonicalTemplate' } };
    const noClass = {};
    const artifacts = { artifacts: { template: 'LabelledTemplate.java' } };
    const resolve = (project: object, revision: { artifacts: Record<string, string> }) =>
      resolveRevisionTemplate(projectRoot, 'revision-001', project, revision);

    await expect(resolve(withClass, artifacts)).resolves.toBeNull();

    await fs.writeFile(path.join(revDir, 'generated-template.java'), 'class G {}', 'utf8');
    expect((await resolve(withClass, artifacts))?.filename).toBe('generated-template.java');

    await fs.writeFile(path.join(revDir, 'LabelledTemplate.java'), 'class L {}', 'utf8');
    expect((await resolve(withClass, artifacts))?.filename).toBe('LabelledTemplate.java');
    expect((await resolve(noClass, artifacts))?.filename).toBe('LabelledTemplate.java');
    // The legacy alias label is read like the canonical one.
    expect(
      (await resolve(noClass, { artifacts: { generatedTemplate: 'LabelledTemplate.java' } }))?.filename,
    ).toBe('LabelledTemplate.java');

    // A directory carrying the canonical name is not a template file.
    await fs.mkdir(path.join(revDir, 'CanonicalTemplate.java'));
    expect((await resolve(withClass, artifacts))?.filename).toBe('LabelledTemplate.java');
    await fs.rmdir(path.join(revDir, 'CanonicalTemplate.java'));

    await fs.writeFile(path.join(revDir, 'CanonicalTemplate.java'), 'class C {}', 'utf8');
    const resolved = await resolve(withClass, artifacts);
    expect(resolved?.filename).toBe('CanonicalTemplate.java');
    expect(resolved?.filePath).toBe(path.resolve(revDir, 'CanonicalTemplate.java'));
  });

  it('restores only the requested method on fallback generated-template.java while preserving sibling methods, data, and architecture-plan.md', async () => {
    await runNewRevision(projectRoot, 'baseline');
    const rev1Dir = path.join(projectRoot, 'revisions', 'revision-001');
    await fs.writeFile(
      path.join(rev1Dir, 'generated-template.java'),
      sampleTemplate({
        headerBody: 'System.out.println("good-header-v1");',
        footerBody: 'System.out.println("old-footer-v1");',
        constant: '16.0',
      }),
      'utf8',
    );
    await fs.writeFile(path.join(rev1Dir, 'architecture-plan.md'), '# old v1 plan\n', 'utf8');
    await fs.writeFile(path.join(rev1Dir, 'cv-data.json'), '{"name":"Old"}\n', 'utf8');
    const rev1 = await loadRevision(projectRoot, 'revision-001');
    await saveRevision(projectRoot, {
      ...rev1,
      artifacts: {
        userRequest: 'user-request.md',
        template: 'generated-template.java',
        architecturePlan: 'architecture-plan.md',
        data: 'cv-data.json',
      },
    });

    await runNewRevision(projectRoot, 'edited header and footer');
    const rev2Dir = path.join(projectRoot, 'revisions', 'revision-002');
    await fs.writeFile(
      path.join(rev2Dir, 'generated-template.java'),
      sampleTemplate({
        headerBody: 'System.out.println("broken-header-v2");',
        footerBody: 'System.out.println("improved-footer-v2");',
        constant: '28.0',
      }),
      'utf8',
    );
    await fs.writeFile(path.join(rev2Dir, 'architecture-plan.md'), '# keep draft v2 plan\n', 'utf8');
    await fs.writeFile(path.join(rev2Dir, 'cv-data.json'), '{"name":"KeepMe"}\n', 'utf8');
    const rev2 = await loadRevision(projectRoot, 'revision-002');
    await saveRevision(projectRoot, {
      ...rev2,
      changedComponents: ['renderHeader', 'renderFooter'],
      artifacts: {
        userRequest: 'user-request.md',
        template: 'generated-template.java',
        architecturePlan: 'architecture-plan.md',
        data: 'cv-data.json',
      },
    });

    const restored = await runRestoreComponent(projectRoot, 'renderHeader', {
      from: 'revision-001',
    });
    expect(restored.id).toBe('revision-003');
    expect(restored.parentRevisionId).toBe('revision-002');
    expect(restored.status).toBe('DRAFT');

    const rev3Dir = path.join(projectRoot, 'revisions', restored.id);
    const patchedJava = await fs.readFile(path.join(rev3Dir, 'generated-template.java'), 'utf8');
    expect(patchedJava).toContain('good-header-v1');
    expect(patchedJava).not.toContain('broken-header-v2');
    // Sibling method and constants from draft remain intact.
    expect(patchedJava).toContain('improved-footer-v2');
    expect(patchedJava).not.toContain('old-footer-v1');
    expect(patchedJava).toContain('MARGIN = 28.0');

    // Other draft source files (architecture-plan.md, cv-data.json) are NOT overwritten from --from.
    await expect(fs.readFile(path.join(rev3Dir, 'architecture-plan.md'), 'utf8')).resolves.toBe(
      '# keep draft v2 plan\n',
    );
    await expect(fs.readFile(path.join(rev3Dir, 'cv-data.json'), 'utf8')).resolves.toBe(
      '{"name":"KeepMe"}\n',
    );
    expect(restored.changedComponents).toEqual(['renderHeader', 'renderFooter']);
    expect(restored.artifacts).toEqual({
      userRequest: 'user-request.md',
      template: 'generated-template.java',
      architecturePlan: 'architecture-plan.md',
      data: 'cv-data.json',
    });
    expect(restored.pendingArtifacts).toEqual(['output.pdf', 'output.png']);
  });

  it('resolves canonical <PublicClass>.java via FQCN and simple project.render.templateClass and prefers it over generated-template.java', async () => {
    const proj = await loadProject(projectRoot);
    await saveProject(projectRoot, {
      ...proj,
      render: { templateClass: 'com.demcha.examples.cv.GeneratedCvTemplate' },
    });

    await runNewRevision(projectRoot, 'v1 canonical');
    const rev1Dir = path.join(projectRoot, 'revisions', 'revision-001');
    // Both canonical and fallback exist; canonical MUST win.
    await fs.writeFile(
      path.join(rev1Dir, 'GeneratedCvTemplate.java'),
      sampleTemplate({
        headerBody: 'System.out.println("canonical-v1-header");',
        footerBody: 'System.out.println("canonical-v1-footer");',
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(rev1Dir, 'generated-template.java'),
      sampleTemplate({
        headerBody: 'System.out.println("stale-fallback-v1");',
        footerBody: 'System.out.println("stale-fallback-v1");',
      }),
      'utf8',
    );

    await runNewRevision(projectRoot, 'v2 canonical');
    const rev2Dir = path.join(projectRoot, 'revisions', 'revision-002');
    await fs.writeFile(
      path.join(rev2Dir, 'GeneratedCvTemplate.java'),
      sampleTemplate({
        headerBody: 'System.out.println("bad-canonical-v2-header");',
        footerBody: 'System.out.println("keep-canonical-v2-footer");',
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(rev2Dir, 'generated-template.java'),
      sampleTemplate({
        headerBody: 'System.out.println("stale-fallback-v2");',
        footerBody: 'System.out.println("stale-fallback-v2");',
      }),
      'utf8',
    );
    const rev2 = await loadRevision(projectRoot, 'revision-002');
    await saveRevision(projectRoot, {
      ...rev2,
      changedComponents: ['header'],
      artifacts: {
        userRequest: 'user-request.md',
        template: 'generated-template.java',
      },
    });

    const restored = await runRestoreComponent(projectRoot, 'header', { from: 'revision-001' });
    const rev3Dir = path.join(projectRoot, 'revisions', restored.id);

    const canonicalContent = await fs.readFile(
      path.join(rev3Dir, 'GeneratedCvTemplate.java'),
      'utf8',
    );
    expect(canonicalContent).toContain('canonical-v1-header');
    expect(canonicalContent).toContain('keep-canonical-v2-footer');
    expect(canonicalContent).not.toContain('stale-fallback');
    expect(restored.artifacts.template).toBe('GeneratedCvTemplate.java');

    // Also verify simple (non-FQCN) templateClass name.
    const proj2 = await loadProject(projectRoot);
    await saveProject(projectRoot, {
      ...proj2,
      render: { templateClass: 'GeneratedCvTemplate' },
    });
    // revision-003 drops its artifacts label, so only the simple templateClass
    // can lead it to GeneratedCvTemplate.java (the stale fallback is still there).
    await fs.writeFile(
      path.join(rev3Dir, 'GeneratedCvTemplate.java'),
      canonicalContent.replace('System.out.println("exp-default");', 'System.out.println("bad-exp-v3");'),
      'utf8',
    );
    await saveRevision(projectRoot, {
      ...(await loadRevision(projectRoot, restored.id)),
      changedComponents: ['work-experience'],
      artifacts: { userRequest: 'user-request.md' },
    });
    const restored2 = await runRestoreComponent(projectRoot, 'work-experience', {
      from: 'revision-001',
    });
    expect(restored2.artifacts.template).toBe('GeneratedCvTemplate.java');
    const patched2 = await fs.readFile(
      path.join(projectRoot, 'revisions', restored2.id, 'GeneratedCvTemplate.java'),
      'utf8',
    );
    expect(patched2).toContain('exp-default');
    expect(patched2).not.toContain('bad-exp-v3');
    expect(patched2).toContain('canonical-v1-header');
  });

  it('resolves template via revision.artifacts.template and supports cross-filename draft/source restoration', async () => {
    // No project.render.templateClass: revision-001 uses artifacts.template (CustomInvoice.java),
    // while revision-002 uses generated-template.java (and vice versa).
    await runNewRevision(projectRoot, 'v1 custom');
    const rev1Dir = path.join(projectRoot, 'revisions', 'revision-001');
    await fs.writeFile(
      path.join(rev1Dir, 'CustomInvoice.java'),
      sampleTemplate({
        className: 'CustomInvoice',
        headerBody: 'System.out.println("from-custom-v1");',
        workExpBody: 'System.out.println("exp-from-custom-v1");',
        footerBody: 'System.out.println("old-footer");',
      }),
      'utf8',
    );
    const rev1 = await loadRevision(projectRoot, 'revision-001');
    await saveRevision(projectRoot, {
      ...rev1,
      artifacts: {
        userRequest: 'user-request.md',
        template: 'CustomInvoice.java',
      },
    });

    await runNewRevision(projectRoot, 'v2 flow name', { empty: true });
    const rev2Dir = path.join(projectRoot, 'revisions', 'revision-002');
    await fs.writeFile(
      path.join(rev2Dir, 'generated-template.java'),
      sampleTemplate({
        className: 'CustomInvoice',
        headerBody: 'System.out.println("bad-flow-v2");',
        workExpBody: 'System.out.println("bad-exp-v2");',
        footerBody: 'System.out.println("keep-flow-v2-footer");',
      }),
      'utf8',
    );
    const rev2 = await loadRevision(projectRoot, 'revision-002');
    await saveRevision(projectRoot, {
      ...rev2,
      changedComponents: ['work-experience'],
      artifacts: {
        userRequest: 'user-request.md',
        template: 'generated-template.java',
      },
    });

    const restored = await runRestoreComponent(projectRoot, 'work-experience', {
      from: 'revision-001',
    });
    const rev3Dir = path.join(projectRoot, 'revisions', restored.id);
    const patched = await fs.readFile(path.join(rev3Dir, 'generated-template.java'), 'utf8');
    expect(patched).toContain('exp-from-custom-v1');
    expect(patched).toContain('keep-flow-v2-footer');
    expect(restored.artifacts.template).toBe('generated-template.java');
  });

  it('ignores unsafe traversal paths in artifacts.template and falls back cleanly', async () => {
    // Real files sit where the unsafe labels point, so only the filename guard
    // keeps them from being read.
    const trap = sampleTemplate({
      headerBody: 'System.out.println("outside-trap");',
      footerBody: 'System.out.println("outside-trap");',
    });
    await fs.writeFile(path.join(projectRoot, 'outside.java'), trap, 'utf8');
    await runNewRevision(projectRoot, 'v1');
    const rev1Dir = path.join(projectRoot, 'revisions', 'revision-001');
    await fs.writeFile(
      path.join(rev1Dir, 'generated-template.java'),
      sampleTemplate({
        headerBody: 'System.out.println("safe-v1");',
        footerBody: 'System.out.println("f1");',
      }),
      'utf8',
    );
    const rev1 = await loadRevision(projectRoot, 'revision-001');
    await saveRevision(projectRoot, {
      ...rev1,
      artifacts: {
        userRequest: 'user-request.md',
        template: '../../outside.java',
      },
    });

    await runNewRevision(projectRoot, 'v2');
    const rev2Dir = path.join(projectRoot, 'revisions', 'revision-002');
    await fs.mkdir(path.join(rev2Dir, 'sub'), { recursive: true });
    await fs.writeFile(path.join(rev2Dir, 'sub', 'nested.java'), trap, 'utf8');
    await fs.writeFile(
      path.join(rev2Dir, 'generated-template.java'),
      sampleTemplate({
        headerBody: 'System.out.println("bad-v2");',
        footerBody: 'System.out.println("keep-f2");',
      }),
      'utf8',
    );
    const rev2 = await loadRevision(projectRoot, 'revision-002');
    await saveRevision(projectRoot, {
      ...rev2,
      changedComponents: ['Header'],
      artifacts: {
        userRequest: 'user-request.md',
        template: 'sub/nested.java',
      },
    });

    const restored = await runRestoreComponent(projectRoot, 'Header', { from: 'revision-001' });
    const rev3Dir = path.join(projectRoot, 'revisions', restored.id);
    const patched = await fs.readFile(path.join(rev3Dir, 'generated-template.java'), 'utf8');
    expect(patched).toContain('safe-v1');
    expect(patched).toContain('keep-f2');
    expect(patched).not.toContain('outside-trap');
    await expect(fs.readFile(path.join(rev2Dir, 'sub', 'nested.java'), 'utf8')).resolves.toBe(trap);
    expect(restored.artifacts.template).toBe('generated-template.java');
  });

  it('strips render, review, and handoff artifacts, writes fresh user-request.md, and resets pendingArtifacts', async () => {
    await runNewRevision(projectRoot, 'baseline');
    const rev1Dir = path.join(projectRoot, 'revisions', 'revision-001');
    await fs.writeFile(
      path.join(rev1Dir, 'generated-template.java'),
      sampleTemplate({
        headerBody: 'System.out.println("good-header");',
        footerBody: 'System.out.println("old-footer");',
      }),
      'utf8',
    );
    await fs.writeFile(path.join(rev1Dir, 'layout-snapshot.json'), '{"old":true}', 'utf8');
    await fs.writeFile(path.join(rev1Dir, 'visual-review.md'), '# old review', 'utf8');
    await fs.writeFile(path.join(rev1Dir, 'visual-review.json'), '{"verdict":"REVISE"}', 'utf8');
    await fs.writeFile(path.join(rev1Dir, 'handoff.json'), '{"validated":true}', 'utf8');

    await runNewRevision(projectRoot, 'edited header');
    const rev2Dir = path.join(projectRoot, 'revisions', 'revision-002');
    await fs.writeFile(
      path.join(rev2Dir, 'generated-template.java'),
      sampleTemplate({
        headerBody: 'System.out.println("bad-header");',
        footerBody: 'System.out.println("keep-footer");',
      }),
      'utf8',
    );
    await fs.writeFile(path.join(rev2Dir, 'cv-data.json'), '{"name":"KeepMe"}\n', 'utf8');
    await fs.writeFile(path.join(rev2Dir, 'output.pdf'), 'stale-pdf', 'utf8');
    await fs.writeFile(path.join(rev2Dir, 'output.png'), 'stale-png', 'utf8');
    await fs.writeFile(path.join(rev2Dir, 'visual-review.json'), '{"verdict":"REVISE"}', 'utf8');
    await fs.writeFile(path.join(rev2Dir, 'visual-review.md'), '# stale review', 'utf8');
    await fs.writeFile(path.join(rev2Dir, 'layout-snapshot.json'), '{"draft":true}', 'utf8');
    await fs.writeFile(path.join(rev2Dir, 'handoff.json'), '{"validated":true}', 'utf8');
    await fs.writeFile(path.join(rev2Dir, 'attempts.json'), '[]', 'utf8');
    await fs.mkdir(path.join(rev2Dir, 'attempts', '001'), { recursive: true });
    await fs.writeFile(path.join(rev2Dir, 'attempts', '001', 'output.png'), 'stale', 'utf8');

    const rev2 = await loadRevision(projectRoot, 'revision-002');
    await saveRevision(projectRoot, {
      ...rev2,
      changedComponents: ['Header'],
      artifacts: {
        userRequest: 'user-request.md',
        template: 'generated-template.java',
        data: 'cv-data.json',
        pdf: 'output.pdf',
        preview: 'output.png',
        layoutSnapshot: 'layout-snapshot.json',
        visualReview: 'visual-review.md',
        visualReviewJson: 'visual-review.json',
        handoff: 'handoff.json',
      },
      pendingArtifacts: [],
    });

    const restored = await runRestoreComponent(projectRoot, 'Header', { from: 'revision-001' });
    const rev3Dir = path.join(projectRoot, 'revisions', restored.id);

    const patched = await fs.readFile(path.join(rev3Dir, 'generated-template.java'), 'utf8');
    expect(patched).toContain('good-header');
    expect(patched).toContain('keep-footer');
    await expect(fs.readFile(path.join(rev3Dir, 'cv-data.json'), 'utf8')).resolves.toBe(
      '{"name":"KeepMe"}\n',
    );

    for (const forbidden of [
      'output.pdf',
      'output.png',
      'layout-snapshot.json',
      'visual-review.md',
      'visual-review.json',
      'handoff.json',
      'attempts.json',
      'attempts/001/output.png',
    ]) {
      await expect(fs.access(path.join(rev3Dir, forbidden))).rejects.toThrow();
    }

    const req = await fs.readFile(path.join(rev3Dir, 'user-request.md'), 'utf8');
    expect(req).toContain('restore-component Header --from revision-001');
    expect(req).not.toContain('edited header');

    expect(restored.artifacts).toEqual({
      userRequest: 'user-request.md',
      template: 'generated-template.java',
      data: 'cv-data.json',
    });
    expect(restored.pendingArtifacts).toEqual(['output.pdf', 'output.png']);
    expect(restored.changedComponents).toEqual(['Header']);
  });

  it('refuses with zero disk side effects when preconditions or Java parsing fail', async () => {
    await runNewRevision(projectRoot, 'v1');
    await runNewRevision(projectRoot, 'v2');
    const rev1Dir = path.join(projectRoot, 'revisions', 'revision-001');
    const rev2Dir = path.join(projectRoot, 'revisions', 'revision-002');

    const assertNoSideEffects = async (
      action: () => Promise<unknown>,
      expectedError: RegExp | (new (...args: never[]) => Error),
    ) => {
      const projBefore = await loadProject(projectRoot);
      const revsBefore = await listRevisions(projectRoot);
      const entriesBefore = await fs.readdir(path.join(projectRoot, 'revisions'));

      await expect(action()).rejects.toThrow(expectedError);

      expect(await loadProject(projectRoot)).toEqual(projBefore);
      expect(await listRevisions(projectRoot)).toEqual(revsBefore);
      expect(await fs.readdir(path.join(projectRoot, 'revisions'))).toEqual(entriesBefore);
      await expect(fs.access(path.join(projectRoot, REVISION_LOCK_FILE))).rejects.toThrow();
    };

    // 1. Empty component name / missing --from / malformed --from
    await assertNoSideEffects(
      () => runRestoreComponent(projectRoot, '   ', { from: 'revision-001' }),
      /component name is required/,
    );
    await assertNoSideEffects(
      () => runRestoreComponent(projectRoot, 'Header', { from: '' }),
      /--from <revisionId> is required/,
    );
    await assertNoSideEffects(
      () => runRestoreComponent(projectRoot, 'Header', { from: '../revision-001' }),
      InvalidRevisionIdError,
    );

    // 2. Component not in changedComponents
    await assertNoSideEffects(
      () => runRestoreComponent(projectRoot, 'Header', { from: 'revision-001' }),
      /not listed in the current draft's changedComponents/,
    );

    // Put Header in changedComponents for subsequent checks
    const rev2 = await loadRevision(projectRoot, 'revision-002');
    await saveRevision(projectRoot, { ...rev2, changedComponents: ['Header'] });

    // 3. Nonexistent valid-format --from
    await assertNoSideEffects(
      () => runRestoreComponent(projectRoot, 'Header', { from: 'revision-999' }),
      RevisionNotFoundError,
    );

    // 4. Missing template in draft
    await assertNoSideEffects(
      () => runRestoreComponent(projectRoot, 'Header', { from: 'revision-001' }),
      /no Java template found in current draft revision-002/,
    );

    // 5. Missing template in source
    await fs.writeFile(
      path.join(rev2Dir, 'generated-template.java'),
      sampleTemplate({ headerBody: 'draft();', footerBody: 'f();' }),
      'utf8',
    );
    await assertNoSideEffects(
      () => runRestoreComponent(projectRoot, 'Header', { from: 'revision-001' }),
      /no Java template found in source revision revision-001/,
    );

    // 6. Missing method in source
    await fs.writeFile(
      path.join(rev1Dir, 'generated-template.java'),
      'public class T { private void renderFooter() {} }\n',
      'utf8',
    );
    await assertNoSideEffects(
      () => runRestoreComponent(projectRoot, 'Header', { from: 'revision-001' }),
      JavaMethodRestoreError,
    );

    // 7. Missing method in draft
    await fs.writeFile(
      path.join(rev1Dir, 'generated-template.java'),
      sampleTemplate({ headerBody: 'src();', footerBody: 'f();' }),
      'utf8',
    );
    await fs.writeFile(
      path.join(rev2Dir, 'generated-template.java'),
      'public class T { private void renderFooter() {} }\n',
      'utf8',
    );
    await assertNoSideEffects(
      () => runRestoreComponent(projectRoot, 'Header', { from: 'revision-001' }),
      JavaMethodRestoreError,
    );

    // 8. Overloaded method in source
    await fs.writeFile(
      path.join(rev2Dir, 'generated-template.java'),
      sampleTemplate({ headerBody: 'draft();', footerBody: 'f();' }),
      'utf8',
    );
    await fs.writeFile(
      path.join(rev1Dir, 'generated-template.java'),
      'public class T { private void renderHeader() {} private void renderHeader(int x) {} }\n',
      'utf8',
    );
    await assertNoSideEffects(
      () => runRestoreComponent(projectRoot, 'Header', { from: 'revision-001' }),
      /ambiguous/,
    );

    // 9. Unbalanced braces in source
    await fs.writeFile(
      path.join(rev1Dir, 'generated-template.java'),
      'public class T { private void renderHeader() { \n',
      'utf8',
    );
    await assertNoSideEffects(
      () => runRestoreComponent(projectRoot, 'Header', { from: 'revision-001' }),
      /unbalanced braces/,
    );
  });

  it('refuses when there is no current draft', async () => {
    await expect(
      runRestoreComponent(projectRoot, 'Header', { from: 'revision-001' }),
    ).rejects.toThrow(/no current draft/);
  });

  it('serializes concurrent restore-component invocations into distinct sequential IDs', async () => {
    await runNewRevision(projectRoot, 'v1');
    const rev1Dir = path.join(projectRoot, 'revisions', 'revision-001');
    await fs.writeFile(
      path.join(rev1Dir, 'generated-template.java'),
      sampleTemplate({ headerBody: 'good();', footerBody: 'old();' }),
      'utf8',
    );

    await runNewRevision(projectRoot, 'v2');
    const rev2Dir = path.join(projectRoot, 'revisions', 'revision-002');
    await fs.writeFile(
      path.join(rev2Dir, 'generated-template.java'),
      sampleTemplate({ headerBody: 'bad();', footerBody: 'keep();' }),
      'utf8',
    );
    const rev2 = await loadRevision(projectRoot, 'revision-002');
    await saveRevision(projectRoot, { ...rev2, changedComponents: ['Header'] });

    const [a, b] = await Promise.all([
      runRestoreComponent(projectRoot, 'Header', { from: 'revision-001' }),
      runRestoreComponent(projectRoot, 'Header', { from: 'revision-001' }),
    ]);

    expect([a.id, b.id].sort()).toEqual(['revision-003', 'revision-004']);
    const project = await loadProject(projectRoot);
    expect(project.currentDraftRevisionId).toBe('revision-004');
    await expect(fs.access(path.join(projectRoot, REVISION_LOCK_FILE))).rejects.toThrow();
  });
});
