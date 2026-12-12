/**
 * Read/write helpers for template-project.json.
 *
 * Keeps a single shape (TemplateProject) and centralises the "missing project
 * file" error so every command produces the same actionable message.
 */

import { projectFilePath } from './paths.js';
import { readJson, writeJsonAtomic, pathExists } from './json.js';
import { CURRENT_SCHEMA_VERSION } from './types.js';
import type { TemplateProject } from './types.js';

export class ProjectNotFoundError extends Error {
  constructor(projectRoot: string) {
    super(
      `no template-project.json found in ${projectRoot} -- run \`graphcompose-flow init <projectName>\` first`,
    );
    this.name = 'ProjectNotFoundError';
  }
}

export async function assertProjectExists(projectRoot: string): Promise<void> {
  const fp = projectFilePath(projectRoot);
  if (!(await pathExists(fp))) {
    throw new ProjectNotFoundError(projectRoot);
  }
}

export async function loadProject(projectRoot: string): Promise<TemplateProject> {
  await assertProjectExists(projectRoot);
  return readJson<TemplateProject>(projectFilePath(projectRoot));
}

export async function saveProject(projectRoot: string, project: TemplateProject): Promise<void> {
  const stamped: TemplateProject = {
    ...project,
    schemaVersion: project.schemaVersion ?? CURRENT_SCHEMA_VERSION,
  };
  await writeJsonAtomic(projectFilePath(projectRoot), stamped);
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function touchProject(project: TemplateProject): TemplateProject {
  return { ...project, updatedAt: nowIso() };
}
