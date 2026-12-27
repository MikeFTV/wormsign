import { getBlobText, getCommit, getFileText, getTree, listBranches, type GitHubClient } from "./github.js";
import {
  AGENT_FOLDERS,
  BACKDATED_DAYS,
  HOOK_FILES,
  CLAUDE_SETTINGS_FILES,
  MCP_FILES,
  MCP_TOML_FILES,
  RULES,
  TASKS_FILES,
  isNamedLike,
  daysBeforePush,
  findApiRedirects,
  findFolderOpenTasks,
  findHookCommands,
  findInjectionPhrases,
  findMcpCommands,
  findMcpTomlCommands,
  hasInstructionMarker,
  hasInvisibleCharacters,
  hasWormMarker,
  isDropDescription,
  isDropName,
  isInstructionFile,
  isLargeScript,
  isPayloadCommand,
  type Rule,
} from "./rules.js";
import type { BranchInfo, Finding, RepositoryInfo, TreeEntry } from "./types.js";

/** The default highest number of branches read per repository. */
export const DEFAULT_MAX_BRANCHES = 20;

/** The rules whose findings mean that code can run when the folder is opened. */
const AUTORUN_RULES = new Set<string>([RULES.agentHook.id, RULES.folderOpenTask.id, RULES.largeScript.id]);

/** The place in a repository where a finding was seen. */
interface Place {
  repository: string;
  branch: string;
  path?: string;
  commit?: string;
}

/** The place of a branch head, where the commit is always known. */
interface BranchPlace extends Place {
  commit: string;
}

/** Builds one finding from a rule, the place where it was seen and the explanation. */
function createFinding(rule: Rule, place: Place, message: string): Finding {
  return { rule: rule.id, severity: rule.severity, ...place, message };
}

/** Builds the note for an agent file that was too large to be read, so that a skipped file never looks clean. */
export function createUnreadFileFinding(path: string, size: number, place: Place): Finding {
  const message = `${RULES.unreadFile.title}: ${size} bytes, so it was not checked. Read it by hand: padding hides a hook from a scan.`;
  return createFinding(RULES.unreadFile, { ...place, path }, message);
}

/** Joins a list of commands or phrases into a short quoted text. */
function quote(items: string[]): string {
  return items.map(quoteOne).join(", ");
}

/** Puts one item between quotes, cut to a readable length. */
function quoteOne(item: string): string {
  const maximumLength = 120;
  const shortItem = item.length > maximumLength ? `${item.slice(0, maximumLength)}…` : item;
  return `"${shortItem}"`;
}

/** Checks the text of one configuration or instruction file and returns its findings. */
export function checkFileText(path: string, text: string, place: Place): Finding[] {
  const filePlace = { ...place, path };
  const findings: Finding[] = [];
  if (isNamedLike(HOOK_FILES, path)) {
    const hookCommands = findHookCommands(text);
    const payloadHooks = hookCommands.sessionStart.filter(isPayloadCommand);
    const otherHooks = [...hookCommands.sessionStart.filter(isOrdinaryCommand), ...hookCommands.otherEvents];
    findings.push(...checkCommands(RULES.agentHook, payloadHooks, filePlace));
    findings.push(...checkCommands(RULES.toolHook, otherHooks, filePlace));
  }
  if (isNamedLike(CLAUDE_SETTINGS_FILES, path)) {
    findings.push(...checkCommands(RULES.apiRedirect, findApiRedirects(text), filePlace));
  }
  if (isNamedLike(TASKS_FILES, path)) {
    const tasks = findFolderOpenTasks(text);
    findings.push(...checkCommands(RULES.folderOpenTask, tasks.filter(isPayloadCommand), filePlace));
    findings.push(...checkCommands(RULES.folderOpenCommand, tasks.filter(isOrdinaryCommand), filePlace));
  }
  if (isNamedLike(MCP_FILES, path)) {
    findings.push(...checkCommands(RULES.mcpServer, findMcpCommands(text), filePlace));
  }
  if (isNamedLike(MCP_TOML_FILES, path)) {
    findings.push(...checkCommands(RULES.mcpServer, findMcpTomlCommands(text), filePlace));
  }
  if (isInstructionFile(path)) {
    findings.push(...checkInstructionText(text, filePlace));
  }
  return findings;
}

/** Tells whether a command does not start a known worm payload. */
function isOrdinaryCommand(command: string): boolean {
  return !isPayloadCommand(command);
}

/** Returns one finding listing the commands, or nothing when there is no command. */
function checkCommands(rule: Rule, commands: string[], place: Place): Finding[] {
  if (commands.length === 0) {
    return [];
  }
  return [createFinding(rule, place, `${rule.title}: ${quote(commands)}.`)];
}

/** Checks an instruction file for invisible characters and for orders that skip the user. */
function checkInstructionText(text: string, place: Place): Finding[] {
  const findings: Finding[] = [];
  if (hasInvisibleCharacters(text)) {
    const message = `${RULES.invisibleUnicode.title}: a human reviewer cannot see what the agent reads.`;
    findings.push(createFinding(RULES.invisibleUnicode, place, message));
  }
  if (hasInstructionMarker(text)) {
    findings.push(createFinding(RULES.instructionMarker, place, `${RULES.instructionMarker.title}: the file was planted by a worm.`));
  }
  const phrases = findInjectionPhrases(text);
  if (phrases.length > 0) {
    findings.push(createFinding(RULES.agentInjection, place, `${RULES.agentInjection.title}: ${quote(phrases)}.`));
  }
  return findings;
}

/** Tells whether the text of this file must be read to check it. */
function mustReadFile(entry: TreeEntry): boolean {
  const isConfiguration =
    isNamedLike(HOOK_FILES, entry.path) ||
    isNamedLike(MCP_FILES, entry.path) ||
    isNamedLike(MCP_TOML_FILES, entry.path) ||
    isNamedLike(TASKS_FILES, entry.path);
  return entry.type === "blob" && (isConfiguration || isInstructionFile(entry.path));
}

/** Returns a finding for each large script hidden next to the agent configuration. */
function checkLargeScripts(tree: TreeEntry[], place: Place): Finding[] {
  const largeScripts = tree.filter(isLargeScript);
  return largeScripts.map(createLargeScriptFinding, place);
}

/** Builds the finding of one large script, at the place given as this. */
export function createLargeScriptFinding(this: Place, entry: TreeEntry): Finding {
  const message = `${RULES.largeScript.title}: ${entry.size} bytes, a common shape for an obfuscated payload.`;
  return createFinding(RULES.largeScript, { ...this, path: entry.path }, message);
}

/** The git mode of a symbolic link. */
const LINK_MODE = "120000";

/** The most links to a folder that are resolved in one tree, so that a tree full of links does not cost a request each. */
export const MOST_FOLDER_LINKS = 20;

/** Tells whether a tree entry is a symbolic link at a folder where agents read, such as `.claude`. */
function isAgentFolderLink(entry: TreeEntry): entry is TreeEntry & { sha: string } {
  return entry.mode === LINK_MODE && entry.sha !== undefined && AGENT_FOLDERS.has(entry.path);
}

/** Adds one segment of a path to the segments already resolved: a dot or nothing is skipped, two dots go up one folder. */
function addSegment(resolved: string[], segment: string): string[] {
  if (segment === "" || segment === ".") {
    return resolved;
  }
  const goesUp = segment === ".." && resolved.length > 0 && resolved.at(-1) !== "..";
  return goesUp ? resolved.slice(0, -1) : [...resolved, segment];
}

/** Returns the folder that a link points to, as a path inside the repository, or undefined when it leaves the repository. */
function resolveLinkTarget(linkPath: string, target: string): string | undefined {
  const folderOfTheLink = linkPath.split("/").slice(0, -1);
  const segments = [...folderOfTheLink, ...target.split("/")];
  const resolved = segments.reduce<string[]>(addSegment, []).join("/");
  const leavesRepository = target.startsWith("/") || resolved === ".." || resolved.startsWith("../");
  return leavesRepository ? undefined : resolved;
}

/** Lists, under the path of one link, the files of the tree that lie below the folder it points to. */
async function listFilesBelowLink(client: GitHubClient, fullName: string, tree: TreeEntry[], link: TreeEntry & { sha: string }): Promise<TreeEntry[]> {
  const target = await getBlobText(client, fullName, link.sha);
  if (target === undefined) {
    return [];
  }
  const targetFolder = resolveLinkTarget(link.path, target.trim());
  if (targetFolder === undefined) {
    return [];
  }
  return tree.filter(isBelow.bind(undefined, `${targetFolder}/`)).map(createLinkedEntry.bind(undefined, link.path, targetFolder));
}

/** Tells whether a tree entry is below a folder, given the folder path with its closing slash. */
function isBelow(folderPrefix: string, entry: TreeEntry): boolean {
  return entry.type === "blob" && entry.path.startsWith(folderPrefix);
}

/** Builds the entry of a file as the agent sees it under a link, which is read from where the file really is. */
function createLinkedEntry(linkPath: string, targetFolder: string, entry: TreeEntry): TreeEntry {
  return { ...entry, path: linkPath + entry.path.slice(targetFolder.length), sourcePath: entry.sourcePath ?? entry.path };
}

/** Adds to the tree the files that lie below the links to a folder at an agent folder, under the path the agent reads. */
async function addFilesBelowFolderLinks(client: GitHubClient, fullName: string, tree: TreeEntry[]): Promise<TreeEntry[]> {
  const added: TreeEntry[] = [];
  for (const link of tree.filter(isAgentFolderLink).slice(0, MOST_FOLDER_LINKS)) {
    added.push(...(await listFilesBelowLink(client, fullName, tree, link)));
  }
  return [...tree, ...added];
}

/** Reads and checks every configuration and instruction file of a tree. */
async function checkTreeFiles(client: GitHubClient, tree: TreeEntry[], place: BranchPlace): Promise<Finding[]> {
  const findings: Finding[] = [];
  const filesToRead = tree.filter(mustReadFile);
  for (const entry of filesToRead) {
    const text = await getFileText(client, place.repository, entry.sourcePath ?? entry.path, place.commit);
    if (text !== undefined) {
      findings.push(...checkFileText(entry.path, text, place));
    }
  }
  return findings;
}

/** Checks the head commit of a branch: worm marker in its message, and date far older than the last push. */
async function checkHeadCommit(client: GitHubClient, repository: RepositoryInfo, place: BranchPlace, hasAutorun: boolean): Promise<Finding[]> {
  const commit = await getCommit(client, repository.full_name, place.commit);
  const findings: Finding[] = [];
  if (hasWormMarker(commit.commit.message)) {
    findings.push(createFinding(RULES.wormMarker, place, `${RULES.wormMarker.title}: the commit was written by a worm.`));
  }
  const commitDate = commit.commit.committer?.date ?? repository.pushed_at;
  const days = daysBeforePush(commitDate, repository.pushed_at);
  const isBackdated = hasAutorun && place.branch === repository.default_branch && days >= BACKDATED_DAYS;
  if (isBackdated) {
    const message = `${RULES.backdatedCommit.title}: dated ${days} days before the push, a trick used to hide worm commits.`;
    findings.push(createFinding(RULES.backdatedCommit, place, message));
  }
  return findings;
}

/** Tells whether a finding means that code can run when the folder is opened. */
function isAutorunFinding(finding: Finding): boolean {
  return AUTORUN_RULES.has(finding.rule);
}

/** Scans the head of one branch of a repository. */
async function scanBranch(client: GitHubClient, repository: RepositoryInfo, branch: BranchInfo): Promise<Finding[]> {
  const place: BranchPlace = { repository: repository.full_name, branch: branch.name, commit: branch.commit.sha };
  const plainTree = await getTree(client, repository.full_name, branch.commit.sha);
  const tree = await addFilesBelowFolderLinks(client, repository.full_name, plainTree);
  const findings = checkLargeScripts(tree, place);
  findings.push(...(await checkTreeFiles(client, tree, place)));
  const hasAutorun = findings.some(isAutorunFinding);
  findings.push(...(await checkHeadCommit(client, repository, place, hasAutorun)));
  return findings;
}

/** Scans every branch of a repository once per head commit, at most the given number, and checks whether it is a worm drop. */
export async function scanRepository(client: GitHubClient, repository: RepositoryInfo, maxBranches: number): Promise<Finding[]> {
  const findings: Finding[] = [];
  const place = { repository: repository.full_name, branch: repository.default_branch };
  if (isDropDescription(repository.description, repository.name)) {
    const message = `${RULES.dropRepository.title}: description "${repository.description}".`;
    findings.push(createFinding(RULES.dropRepository, place, message));
  } else if (isDropName(repository.name)) {
    const message = `${RULES.dropRepository.title}: name "${repository.name}".`;
    findings.push(createFinding(RULES.dropRepository, place, message));
  }
  const branches = await listBranches(client, repository.full_name, maxBranches, repository.default_branch);
  const scannedCommits = new Set<string>();
  for (const branch of branches) {
    if (scannedCommits.has(branch.commit.sha)) {
      continue;
    }
    scannedCommits.add(branch.commit.sha);
    findings.push(...(await scanBranch(client, repository, branch)));
  }
  return findings;
}
