/**
 * `graphcompose-flow restore-component <name> --from <revisionId>` — selective
 * method-level rollback.
 *
 * Resolves the Java template file for both the current draft and the source
 * revision independently (`<SimpleClassName>.java` from
 * `project.render.templateClass` -> `revision.artifacts.template` ->
 * `generated-template.java`; the first and last are the build's names), extracts ONLY the target top-level method
 * (including its leading Javadoc and annotations) from `--from`, and splices
 * it into a new DRAFT built from the current draft's sources (skipping render,
 * review, and handoff artifacts).
 *
 * All preconditions — including template resolution, Java lexical/brace
 * validation, and unambiguous method matching — are verified before allocating
 * the next revision ID or writing anything into a new revision folder.
 *
 * `<name>` must already appear in the current draft's `changedComponents` —
 * otherwise we have no evidence that the region was touched and we refuse so
 * users do not restore unrelated content.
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
  canonicaliseArtifacts,
  copyRevisionBody,
  loadRevision,
  nextRevisionId,
  resolveRevisionTemplate,
  saveRevision,
} from '../revisionStore.js';
import { assertValidRevisionId, revisionDirPath } from '../paths.js';
import { withProjectRevisionLock } from '../lock.js';
import { restoreJavaMethod } from '../javaMethodRestore.js';
import {
  buildUserRequestBody,
  filterSourceArtifacts,
  isRenderArtifact,
} from './newRevision.js';
import type { Revision } from '../types.js';

export interface RestoreComponentOptions {
  from: string;
}

export async function runRestoreComponent(
  projectRoot: string,
  componentName: string,
  options: RestoreComponentOptions,
): Promise<Revision> {
  const trimmedName = typeof componentName === 'string' ? componentName.trim() : '';
  if (!trimmedName) {
    throw new Error('a component name is required');
  }
  if (!options.from) {
    throw new Error('--from <revisionId> is required');
  }
  assertValidRevisionId(options.from);
  await assertProjectExists(projectRoot);

  return withProjectRevisionLock(projectRoot, async () => {
    const project = await loadProject(projectRoot);
    const draftId = project.currentDraftRevisionId;
    if (!draftId) {
      throw new Error('no current draft. Run new-revision first.');
    }
    const draft = await loadRevision(projectRoot, draftId);
    const source = await loadRevision(projectRoot, options.from);

    const changed = draft.changedComponents ?? [];
    if (!changed.includes(trimmedName)) {
      throw new Error(
        `component "${trimmedName}" is not listed in the current draft's changedComponents (${changed.join(', ') || 'none'}). Refusing to restore — selective restore requires evidence the region was touched.`,
      );
    }

    const draftTemplate = await resolveRevisionTemplate(projectRoot, draft.id, project, draft);
    if (!draftTemplate) {
      throw new Error(
        `no Java template found in current draft ${draft.id} (checked canonical templateClass, artifacts.template, and generated-template.java)`,
      );
    }
    const sourceTemplate = await resolveRevisionTemplate(projectRoot, source.id, project, source);
    if (!sourceTemplate) {
      throw new Error(
        `no Java template found in source revision ${source.id} (checked canonical templateClass, artifacts.template, and generated-template.java)`,
      );
    }

    const [draftJava, sourceJava] = await Promise.all([
      fs.readFile(draftTemplate.filePath, 'utf8'),
      fs.readFile(sourceTemplate.filePath, 'utf8'),
    ]);

    // Extract and splice ONLY the target method before allocating nextRevisionId
    // or creating any directory so failures leave zero side effects on disk.
    const spliced = restoreJavaMethod(draftJava, sourceJava, trimmedName, {
      draftLabel: `${draft.id}/${draftTemplate.filename}`,
      sourceLabel: `${source.id}/${sourceTemplate.filename}`,
    });

    // Build a new DRAFT revision starting from the current draft's sources
    // (skipping render/review/handoff artifacts), then write the patched
    // template over the draft's copy of the same file and a fresh user-request.md.
    const newId = await nextRevisionId(projectRoot);
    const userRequest = `restore-component ${trimmedName} --from ${source.id}`;
    await copyRevisionBody(projectRoot, draftId, newId, { skip: isRenderArtifact });

    const newRevDir = revisionDirPath(projectRoot, newId);
    await fs.writeFile(path.join(newRevDir, draftTemplate.filename), spliced.content, 'utf8');
    await fs.writeFile(
      path.join(newRevDir, 'user-request.md'),
      buildUserRequestBody(userRequest),
      'utf8',
    );

    const changedComponents = Array.from(
      new Set([...(draft.changedComponents ?? []), trimmedName]),
    );
    const artifacts = {
      ...canonicaliseArtifacts(filterSourceArtifacts(draft.artifacts)),
      template: draftTemplate.filename,
      userRequest: 'user-request.md',
    };

    const newRevision: Revision = {
      id: newId,
      parentRevisionId: draft.id,
      status: 'DRAFT',
      userRequest,
      targetGraphComposeVersion: draft.targetGraphComposeVersion,
      skillPack: draft.skillPack,
      changedComponents,
      createdAt: nowIso(),
      artifacts,
      pendingArtifacts: ['output.pdf', 'output.png'],
    };
    await saveRevision(projectRoot, newRevision);

    const updated = touchProject({ ...project, currentDraftRevisionId: newId });
    await saveProject(projectRoot, updated);
    return newRevision;
  });
}
