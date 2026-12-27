import type { Dirent } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { HOOK_FILES, INSTRUCTION_FILES, isInstructionFile, isLargeScript, MCP_FILES, MCP_TOML_FILES, TASKS_FILE } from "./rules.js";
import { checkFileText, createLargeScriptFinding, createUnreadFileFinding } from "./scanner.js";
import type { Finding, TreeEntry } from "./types.js";

/** The branch name written in findings that come from a local folder, which has no branch. */
export const LOCAL_BRANCH = "working tree";

/** The largest file read, so that a huge file planted in the folder cannot exhaust the memory. */
export const LARGEST_LOCAL_FILE_BYTES = 1_000_000;

/** The folders where Cursor, Claude Code and Copilot read their rule files. */
const RULE_FOLDERS = [".cursor/rules", ".claude/rules", ".github/instructions", ".claude/commands", ".claude/agents", ".claude/skills"];

/** Lists the paths, relative to the folder, of every agent configuration and instruction file that the rules read. */
function listFixedPaths(): string[] {
  const allPaths = new Set<string>([...HOOK_FILES, ...MCP_FILES, ...MCP_TOML_FILES, TASKS_FILE, ...INSTRUCTION_FILES]);
  return [...allPaths];
}

/** The names found in each folder read so far, by path relative to the scanned folder, so that no folder is read twice. */
type FolderNames = Map<string, string[]>;

/** Returns the names in one folder, or nothing when it cannot be read. */
async function readFolderNames(folder: string, relativeFolder: string, known: FolderNames): Promise<string[]> {
  const cached = known.get(relativeFolder);
  if (cached !== undefined) {
    return cached;
  }
  const names = await readdir(join(folder, relativeFolder)).catch(returnNoNames);
  known.set(relativeFolder, names);
  return names;
}

/** Returns no names, used when a folder does not exist or cannot be read. */
function returnNoNames(): string[] {
  return [];
}

/**
 * Returns the paths below the folder that name a known path whatever the case of its letters, as written on disk:
 * on a case-sensitive file system `.vscode/Tasks.json` is a different file from `.vscode/tasks.json`, yet macOS and
 * Windows open it as the same one.
 */
async function findCasedPaths(folder: string, knownPath: string, known: FolderNames): Promise<string[]> {
  let prefixes = [""];
  for (const segment of knownPath.split("/")) {
    const next: string[] = [];
    for (const prefix of prefixes) {
      const names = await readFolderNames(folder, prefix, known);
      const matching = names.filter(hasSameLetters.bind(undefined, segment.toLowerCase()));
      next.push(...matching.map(joinPath.bind(undefined, prefix)));
    }
    prefixes = next;
  }
  return prefixes;
}

/** Tells whether a name is the given lower case name written with other letter cases. */
function hasSameLetters(lowerCaseName: string, name: string): boolean {
  return name.toLowerCase() === lowerCaseName;
}

/** Joins a folder path and a name, without a leading slash for the scanned folder itself. */
function joinPath(prefix: string, name: string): string {
  return prefix === "" ? name : `${prefix}/${name}`;
}

/** Lists the paths that exist below the folder for each known path, whatever the case of their letters. */
async function listCasedPaths(folder: string, knownPaths: string[], known: FolderNames): Promise<string[]> {
  const found: string[] = [];
  for (const knownPath of knownPaths) {
    found.push(...(await findCasedPaths(folder, knownPath, known)));
  }
  return found;
}

/**
 * Follows the links of a path and returns the real path of the file it leads to, or undefined when nothing is there
 * or when the file is outside the folder, so that the scan never reads a file that the folder does not hold.
 */
async function resolveInsideFolder(folder: string, fullPath: string): Promise<string | undefined> {
  const realPath = await realpath(fullPath).catch(returnUndefined);
  if (realPath === undefined) {
    return undefined;
  }
  const isInside = realPath.startsWith(folder + sep);
  return isInside ? realPath : undefined;
}

/** Reads a file as text when it is a regular file of a reasonable size, and returns undefined otherwise. */
async function readRegularFile(realPath: string): Promise<string | undefined> {
  const information = await lstat(realPath).catch(returnUndefined);
  const isReadable = information?.isFile() === true && information.size <= LARGEST_LOCAL_FILE_BYTES;
  return isReadable ? readFile(realPath, "utf8").catch(returnUndefined) : undefined;
}

/** Returns the size of a regular file that is larger than the reading limit, and undefined for any other file or a missing one. */
async function findOversizedFileSize(fullPath: string): Promise<number | undefined> {
  const information = await lstat(fullPath).catch(returnUndefined);
  const isOversized = information?.isFile() === true && information.size > LARGEST_LOCAL_FILE_BYTES;
  return isOversized ? information.size : undefined;
}

/** How many folders deep below a rules folder the walk goes, so that a planted tree cannot keep it busy. */
export const DEEPEST_RULE_FOLDER = 8;

/** How many entries of each rules folder the walk reads at most. */
export const MOST_RULE_ENTRIES = 1000;

/** Lists the rule files of the folder, in each rules folder and in the folders below it, never through a link. */
async function listRulePaths(folder: string, known: FolderNames): Promise<string[]> {
  const found: string[] = [];
  for (const ruleFolder of await listCasedPaths(folder, RULE_FOLDERS, known)) {
    await walkRuleFolder(folder, ruleFolder, 0, { found, entriesLeft: MOST_RULE_ENTRIES });
  }
  return found.filter(isInstructionFile);
}

/** The files found so far below the rules folder, and how many more entries may be read. */
interface RuleWalk {
  found: string[];
  entriesLeft: number;
}

/** Adds the files below one rules folder to the walk, and goes into its sub-folders up to the depth and entry limits. */
async function walkRuleFolder(folder: string, relativePath: string, depth: number, walk: RuleWalk): Promise<void> {
  const entries = await readdir(join(folder, relativePath), { withFileTypes: true }).catch(returnNothing);
  entries.sort(compareNames);
  for (const entry of entries) {
    if (walk.entriesLeft === 0) {
      return;
    }
    walk.entriesLeft -= 1;
    const entryPath = `${relativePath}/${entry.name}`;
    if (entry.isDirectory() && depth < DEEPEST_RULE_FOLDER) {
      await walkRuleFolder(folder, entryPath, depth + 1, walk);
    } else if (!entry.isDirectory()) {
      walk.found.push(entryPath);
    }
  }
}

/** Orders two folder entries by name, so that the walk and its limit do not depend on the file system. */
function compareNames(left: Dirent, right: Dirent): number {
  return left.name.localeCompare(right.name, "en");
}

/** Returns no entries, used when the rules folder does not exist or cannot be read. */
function returnNothing(): Dirent[] {
  return [];
}

/** The folders whose scripts are checked for size: where agent and editor payloads hide, and where setup scripts live. */
const SCRIPT_FOLDERS = [".claude", ".cursor", ".gemini", ".vscode", "scripts", ".github"];

/** Lists the large scripts of the folder, as the API scan does, without following a link. */
async function findLargeScripts(folder: string, known: FolderNames): Promise<TreeEntry[]> {
  const found: string[] = [];
  for (const scriptFolder of await listCasedPaths(folder, SCRIPT_FOLDERS, known)) {
    await walkRuleFolder(folder, scriptFolder, 0, { found, entriesLeft: MOST_RULE_ENTRIES });
  }
  const names = await readdir(folder).catch(returnNoNames);
  found.push(...names);
  const entries: TreeEntry[] = [];
  for (const path of found) {
    const information = await lstat(join(folder, path)).catch(returnUndefined);
    if (information?.isFile() === true) {
      entries.push({ path, type: "blob", size: information.size });
    }
  }
  return entries.filter(isLargeScript);
}

/** Checks that the folder exists and is a real folder, and returns its absolute path without symbolic links. */
async function checkFolder(folder: string): Promise<string> {
  const absoluteFolder = resolve(folder);
  const information = await lstat(absoluteFolder).catch(returnUndefined);
  if (information?.isDirectory() !== true) {
    throw new RangeError(`"${folder}" is not a folder.`);
  }
  return realpath(absoluteFolder);
}

/** Returns undefined, used when a missing file is an expected case. */
function returnUndefined(): undefined {
  return undefined;
}

/**
 * Scans the agent configuration and instruction files of a local folder with the same file rules as the API scan.
 * Nothing is run. A symbolic link is read only when it leads to a file inside the folder, and the file is checked
 * under the path of the link, which is the path the agent reads.
 */
export async function scanDirectory(folder: string): Promise<Finding[]> {
  const absoluteFolder = await checkFolder(folder);
  const known: FolderNames = new Map();
  const fixedPaths = await listCasedPaths(absoluteFolder, listFixedPaths(), known);
  const rulePaths = await listRulePaths(absoluteFolder, known);
  const paths = [...fixedPaths, ...rulePaths];
  const place = { repository: basename(absoluteFolder), branch: LOCAL_BRANCH };
  const findings: Finding[] = [];
  for (const script of await findLargeScripts(absoluteFolder, known)) {
    findings.push(createLargeScriptFinding.call(place, script));
  }
  for (const path of paths) {
    const realPath = await resolveInsideFolder(absoluteFolder, join(absoluteFolder, path));
    if (realPath === undefined) {
      continue;
    }
    const text = await readRegularFile(realPath);
    if (text !== undefined) {
      findings.push(...checkFileText(path, text, place));
      continue;
    }
    const oversizedSize = await findOversizedFileSize(realPath);
    if (oversizedSize !== undefined) {
      findings.push(createUnreadFileFinding(path, oversizedSize, place));
    }
  }
  return findings;
}
