#!/usr/bin/env node
/**
 * Project-agnostic render entry point.
 *
 *   node scripts/render.mjs <project-id> [revision-id]
 *   node scripts/render.mjs --project cv-reference --revision revision-009
 *
 * All doc-kind-specific knobs live in the project's
 * template-project.json under the `render` block (see
 * scripts/lib/render-runtime.mjs for the contract).
 *
 * The project is looked up in the resolved workspace: --root, else
 * GRAPHCOMPOSE_FLOW_ROOT, else a graphcompose-flow/ directory found above the
 * cwd, else this repository's own examples/ (see scripts/lib/workspace.mjs).
 *
 * Backward compat: scripts/render-cv-reference.mjs and
 * scripts/render-invoice-reference.mjs are thin shims that delegate
 * here. New reference projects do NOT need a per-project script —
 * just a `render` block in their template-project.json.
 *
 * RENDER_NO_SKIP=1 forces the full pipeline regardless of revision scope.
 */

import {
  InputValidationError,
  validateOutputSuffix,
  validateProjectId,
  validateRevisionId,
  validateSafePath,
} from "./lib/input-validation.mjs";
import { parseSandboxOption, runRender } from "./lib/render-runtime.mjs";
import {
  describeWorkspaceLine,
  installRoot,
  requireProjectDir,
  resolveWorkspace,
} from "./lib/workspace.mjs";

const repoRoot = installRoot();

function printUsage(code = 2) {
  const out = code === 0 ? process.stdout : process.stderr;
  out.write(
    "usage: node scripts/render.mjs <project-id> [revision-id] [--root <workspace>] [--sandbox[=<mode>]]\n" +
      "       node scripts/render.mjs --project <id> --revision <id> [--data-file <path>] [--suffix <str>] [--sandbox[=<mode>] | --no-sandbox]\n",
  );
  process.exit(code);
}

const { projectId, revisionId, root, dataFile, suffix, sandbox } = parseArgs(process.argv.slice(2));
if (!projectId) {
  printUsage(2);
}

try {
  validateProjectId(projectId, "--project");
  validateRevisionId(revisionId, "--revision");
  validateOutputSuffix(suffix, "--suffix");
  if (dataFile !== null) validateSafePath(dataFile, { label: "--data-file" });
  if (root !== null) validateSafePath(root, { label: "--root" });
  parseSandboxOption(sandbox);
} catch (err) {
  if (err instanceof InputValidationError) {
    console.error(`[render] ${err.message}`);
    process.exit(2);
  }
  throw err;
}

const workspace = resolveWorkspace({ explicitRoot: root });
const banner = describeWorkspaceLine(workspace);
if (banner) console.log(banner);

let projectDir;
try {
  projectDir = requireProjectDir(workspace, projectId);
} catch (err) {
  console.error(err.message);
  process.exit(2);
}

runRender({
  repoRoot,
  projectId,
  revisionId,
  projectDir,
  dataFileOverride: dataFile,
  outputSuffix: suffix,
  sandbox,
});

function parseArgs(args) {
  let projectId = null;
  let revisionId = null;
  let root = null;
  let dataFile = null;
  let suffix = "";
  let sandbox = null;
  const positional = [];

  const requireValue = (flag, index) => {
    const val = args[index + 1];
    if (val === undefined) {
      console.error(`[render] ${flag} requires a value`);
      printUsage(2);
    }
    return val;
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      printUsage(0);
    }
    if (arg === "--project" || arg === "-p") {
      projectId = requireValue(arg, i);
      i += 1;
      continue;
    }
    if (arg === "--revision" || arg === "-r") {
      revisionId = requireValue(arg, i);
      i += 1;
      continue;
    }
    if (arg === "--root") {
      root = requireValue(arg, i);
      i += 1;
      continue;
    }
    if (arg === "--data-file") {
      dataFile = requireValue(arg, i);
      i += 1;
      continue;
    }
    if (arg === "--suffix") {
      suffix = requireValue(arg, i);
      i += 1;
      continue;
    }
    if (arg === "--sandbox") {
      sandbox = true;
      continue;
    }
    if (arg.startsWith("--sandbox=")) {
      sandbox = arg.slice("--sandbox=".length);
      continue;
    }
    if (arg === "--no-sandbox") {
      sandbox = false;
      continue;
    }
    if (arg.startsWith("-")) {
      console.error(`[render] unknown argument: ${arg}`);
      printUsage(2);
    }
    positional.push(arg);
  }
  const remaining = [...positional];
  if (projectId === null && remaining.length > 0) projectId = remaining.shift();
  if (revisionId === null && remaining.length > 0) revisionId = remaining.shift();
  if (remaining.length > 0) {
    console.error(`[render] unexpected positional argument: ${remaining[0]}`);
    printUsage(2);
  }
  if (revisionId === null) revisionId = "revision-001";
  return { projectId, revisionId, root, dataFile, suffix, sandbox };
}
