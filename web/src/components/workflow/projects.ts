// Saved and recently used project directories for the workflow launcher.
//
// A project is an absolute directory: picking one fills the run's working
// directory and the workflow's repository input (target_repo and the like), so
// a Python workflow that binds approvals to its working directory gets the same
// path in both. Kept in this browser's localStorage only; the server validates
// every directory when a run starts, so nothing here is trusted.

export interface SavedProject {
  path: string
  name: string
}

export const SAVED_PROJECTS_KEY = 'cao.projects.saved'
export const RECENT_PROJECTS_KEY = 'cao.projects.recent'
export const MAX_RECENT_PROJECTS = 8

/** The last path segment, for a project's default name. */
export function projectName(path: string): string {
  const parts = path.replace(/\/+$/, '').split('/').filter(Boolean)
  return parts.length ? parts[parts.length - 1] : path
}

function readList(key: string): unknown[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeList(key: string, value: unknown[]) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch { /* storage denied or full: projects are a convenience */ }
}

const isAbsolute = (p: unknown): p is string => typeof p === 'string' && p.startsWith('/') && !p.includes('\0')

export function loadSavedProjects(): SavedProject[] {
  return readList(SAVED_PROJECTS_KEY)
    .filter((p: any) => p && isAbsolute(p.path) && typeof p.name === 'string')
    .map((p: any) => ({ path: p.path, name: p.name.trim() || projectName(p.path) }))
}

export function saveProject(path: string, name?: string): SavedProject[] {
  const list = loadSavedProjects().filter(p => p.path !== path)
  const next = [...list, { path, name: (name ?? '').trim() || projectName(path) }]
    .sort((a, b) => a.name.localeCompare(b.name))
  writeList(SAVED_PROJECTS_KEY, next)
  return next
}

export function removeProject(path: string): SavedProject[] {
  const next = loadSavedProjects().filter(p => p.path !== path)
  writeList(SAVED_PROJECTS_KEY, next)
  return next
}

export function loadRecentProjects(): string[] {
  return readList(RECENT_PROJECTS_KEY).filter(isAbsolute).slice(0, MAX_RECENT_PROJECTS)
}

/** Move `path` to the front of the recent list. */
export function rememberRecentProject(path: string): string[] {
  if (!isAbsolute(path)) return loadRecentProjects()
  const next = [path, ...loadRecentProjects().filter(p => p !== path)].slice(0, MAX_RECENT_PROJECTS)
  writeList(RECENT_PROJECTS_KEY, next)
  return next
}

// Inputs that name the project's repository: they follow the chosen project.
const REPO_INPUT = /^(target_repo|repo|repository|repo_path|repo_dir|project|project_dir|project_root|project_path|target_dir)$/i

export function isProjectInput(key: string): boolean {
  return REPO_INPUT.test(key.trim())
}

// Inputs that hold a piece of writing, such as a requirement: a large text area.
const LONG_TEXT_INPUT = /^(requirement|requirements|prompt|task|description|instructions|goal|request|brief|spec|specification|feature)$/i

export function isLongTextInput(key: string, value: string): boolean {
  return LONG_TEXT_INPUT.test(key.trim()) || value.includes('\n')
}

/** A launch input's value as the launcher's text field holds it. */
export function inputValueText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}
