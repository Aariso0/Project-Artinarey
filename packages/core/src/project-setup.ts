import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, parse, resolve, sep } from 'node:path';
import { loadConfig } from './config.ts';
import { ArtinareyError } from './errors.ts';
import { newId } from './ids.ts';
import { projectStore, resolveXdgPaths } from './paths.ts';
import { openRegistry, type Project, type Registry } from './registry.ts';
import { auditProjectRemoval, findMarker, readMarker, writeMarker } from './identity.ts';
import { installHooks } from './hooks.ts';
import { ensureExcludeBlock, globalIgnoreCoverage, listGitWorktrees, resolveRepo } from './worktree.ts';

export type ProjectSetupResult = {
  projectId: string;
  worktreeId: string;
  path: string;
  name: string;
  hooksNote: string;
  globalIgnore: string;
};

/** Registers an existing repository root and its main worktree. Idempotent. */
export function registerProjectAt(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
): ProjectSetupResult {
  const requested = resolve(path);
  if (!existsSync(requested)) {
    throw new ArtinareyError('INVALID_INPUT', `path does not exist: ${requested}`);
  }
  const { root, commonDir } = resolveRepo(requested);
  ensureExcludeBlock(commonDir);
  const hooks = installHooks(root, commonDir);
  const coverage = globalIgnoreCoverage(root);
  const paths = resolveXdgPaths(env);
  const registry = openRegistry(paths.registryFile);
  try {
    let project = registry.projects.list().find((row) => row.repoCommonDir === commonDir);
    if (!project) {
      project = registry.projects.create({
        name: basename(root),
        repoCommonDir: commonDir,
        storeDir: projectStore(
          loadConfig(join(paths.configDir, 'config.json')).dataRoot || paths.dataRoot,
          newId(),
        ),
      });
      mkdirSync(project.storeDir, { recursive: true });
    }

    const marker = findMarker(root);
    const registered = registry.worktrees.list(project.id);
    const fromMarker = marker?.dir === root && marker.marker.project_id === project.id
      ? registered.find((row) => row.id === marker.marker.worktree_id && row.path === root)
      : undefined;
    const worktree = fromMarker ?? registered.find((row) => row.path === root);
    const worktreeId = worktree?.id ?? newId();
    const branch = listGitWorktrees(root).find((row) => row.path === root)?.branch ?? null;
    registry.worktrees.upsert({ id: worktreeId, projectId: project.id, path: root, branch });
    writeMarker(root, project.id, worktreeId);

    const globalIgnore = coverage.globalFile === null
      ? 'no global excludes file'
      : coverage.coversWorktrees
        ? `covers .worktrees/ via ${coverage.globalFile}`
        : `does not cover .worktrees/ (${coverage.globalFile})`;
    return {
      projectId: project.id,
      worktreeId,
      path: root,
      name: project.name,
      hooksNote: hooks.note,
      globalIgnore,
    };
  } finally {
    registry.close();
  }
}

export type ProjectRemovalResult = {
  removed: true;
  auditWritten: boolean;
  auditError?: string;
};

function forgetProject(registry: Registry, projectId: string): void {
  const personas = registry.personas.list(projectId);
  for (const persona of personas) registry.bindings.release(persona.id);
  registry.sessions.deleteForProject(projectId);
  for (const persona of personas) registry.personas.delete(persona.id);
  for (const worktree of registry.worktrees.list(projectId)) registry.worktrees.delete(worktree.id);
  registry.moves.deleteForProject(projectId);
  registry.projects.delete(projectId);
}

function writeProjectAudit(
  project: Project, kind: 'unregistered' | 'deleted',
): Pick<ProjectRemovalResult, 'auditWritten' | 'auditError'> {
  try {
    auditProjectRemoval(project.storeDir, project.id, kind);
    return { auditWritten: true };
  } catch (err) {
    return {
      auditWritten: false,
      auditError: err instanceof Error ? err.message : String(err),
    };
  }
}

function assertDeletablePath(path: string, label: string): string {
  const target = resolve(path);
  if (target === parse(target).root || target === homedir()) {
    throw new ArtinareyError('INVALID_INPUT', `refusing to delete ${label}: ${target}`);
  }
  return target;
}

export function unregisterProject(registry: Registry, projectId: string): ProjectRemovalResult {
  const project = registry.projects.get(projectId);
  if (!project) throw new ArtinareyError('NOT_FOUND', `unknown project: ${projectId}`);
  const audit = writeProjectAudit(project, 'unregistered');
  forgetProject(registry, projectId);
  return { removed: true, ...audit };
}

function assertOwnedWorktree(project: Project, path: string): void {
  const marker = readMarker(path);
  if (!marker) {
    throw new ArtinareyError(
      'INVALID_INPUT',
      `refusing to delete worktree without an Artinarey marker: ${path}`,
    );
  }
  if (marker.project_id !== project.id) {
    throw new ArtinareyError(
      'INVALID_INPUT',
      `refusing to delete worktree from another project: ${path}`,
    );
  }
}

export function deleteProject(registry: Registry, projectId: string): ProjectRemovalResult {
  const project = registry.projects.get(projectId);
  if (!project) throw new ArtinareyError('NOT_FOUND', `unknown project: ${projectId}`);
  const root = assertDeletablePath(dirname(project.repoCommonDir), 'repository');
  const store = assertDeletablePath(project.storeDir, 'store');
  const worktrees = [...new Set(registry.worktrees.list(projectId).map((row) => resolve(row.path)))];
  const outside = worktrees.filter((path) => path !== root && !path.startsWith(root + sep));

  const repositoryExists = existsSync(root);
  if (repositoryExists) {
    let commonDir: string;
    try {
      commonDir = resolveRepo(root).commonDir;
    } catch {
      throw new ArtinareyError('INVALID_INPUT', `repository root is not a git repository: ${root}`);
    }
    if (commonDir !== resolve(project.repoCommonDir)) {
      throw new ArtinareyError('INVALID_INPUT', 'repository root does not match the registered project');
    }
  }

  for (const path of outside) {
    if (!existsSync(path)) continue;
    assertDeletablePath(path, 'worktree');
    assertOwnedWorktree(project, path);
  }

  const audit = writeProjectAudit(project, 'deleted');
  for (const path of outside) rmSync(path, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
  rmSync(store, { recursive: true, force: true });
  forgetProject(registry, projectId);
  return { removed: true, ...audit };
}

function withoutCredentials(value: string): string {
  return value.replace(/\/\/[^/@\s]+@/, '//***@');
}

/** Spawn Git without blocking the daemon's request loop while a clone runs. */
function runClone(url: string, destination: string, parent: string): Promise<void> {
  return new Promise((finished, failed) => {
    execFile('git', ['clone', '--', url, destination], {
      cwd: parent, encoding: 'utf8',
    }, (error) => {
      if (error) failed(error);
      else finished();
    });
  });
}

/** Clones into a new folder, then registers it like an existing repository. */
export async function cloneProjectInto(
  url: string,
  target: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<ProjectSetupResult> {
  if (!url || typeof url !== 'string') {
    throw new ArtinareyError('INVALID_INPUT', 'clone needs a repository URL');
  }
  const destination = resolve(cwd, target);
  if (existsSync(destination) && readdirSync(destination).length > 0) {
    throw new ArtinareyError('INVALID_INPUT', `target folder is not empty: ${destination}`);
  }
  const parent = dirname(destination);
  mkdirSync(parent, { recursive: true });
  try {
    await runClone(url, destination, parent);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ArtinareyError('INVALID_INPUT', `clone failed: ${withoutCredentials(message)}`);
  }
  return registerProjectAt(destination, env);
}
