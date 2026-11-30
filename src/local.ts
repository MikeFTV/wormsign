import type { Dirent } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { HOOK_FILES, INSTRUCTION_FILES, isInstructionFile, MCP_FILES, MCP_TOML_FILES, TASKS_FILE } from "./rules.js";
import { checkFileText, createUnreadFileFinding } from "./scanner.js";
import type { Finding } from "./types.js";

/** The branch name written in findings that come from a local folder, which has no branch. */
export const LOCAL_BRANCH = "working tree";

/** The largest file read, so that a huge file planted in the folder cannot exhaust the memory. */
export const LARGEST_LOCAL_FILE_BYTES = 1_000_000;

/** The folders where Cursor, Claude Code and Copilot read their rule files. */
const RULE_FOLDERS = [".cursor/rules", ".claude/rules", ".github/instructions"];

/** Lists the paths, relative to the folder, of every agent configuration and instruction file that the rules read. */
function listFixedPaths(): string[] {
  const allPaths = new Set<string>([...HOOK_FILES, ...MCP_FILES, ...MCP_TOML_FILES, TASKS_FILE, ...INSTRUCTION_FILES]);
  return [...allPaths];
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
async function listRulePaths(folder: string): Promise<string[]> {
  const found: string[] = [];
  for (const ruleFolder of RULE_FOLDERS) {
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
  const rulePaths = await listRulePaths(absoluteFolder);
  const paths = [...listFixedPaths(), ...rulePaths];
  const place = { repository: basename(absoluteFolder), branch: LOCAL_BRANCH };
  const findings: Finding[] = [];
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
