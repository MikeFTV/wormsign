#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { formatJson, formatSarif, formatText, isWormSign, scan, scanDirectory } from "./index.js";
import type { ScanOptions, ScanResult } from "./index.js";

/** The version printed in reports, kept equal to the one in package.json. */
export const VERSION = "1.0.3";

/** The exit code when no finding was found. */
export const EXIT_CLEAN = 0;
/** The exit code when at least one worm sign (critical or high) was found; notes to review alone keep 0. */
export const EXIT_FINDINGS = 1;
/** The exit code when the scan could not run. */
export const EXIT_ERROR = 2;

const USAGE = `Usage: wormsign <owner | owner/repo> [--json | --sarif] [--max-branches <n>]
       wormsign --path <folder> [--json | --sarif]

Scans GitHub repositories for agent worms (Miasma, Mini Shai-Hulud) through the API only:
nothing is cloned, nothing is run. Set GITHUB_TOKEN (for example: GITHUB_TOKEN=$(gh auth token)).
With --path, reads the agent configuration files of a local folder instead, before an agent opens it.`;

/** The options read from the command line. */
export interface CommandLine {
  target: string;
  format: "text" | "json" | "sarif";
  maxBranches?: number;
  /** The local folder to scan instead of GitHub, given with --path. */
  path?: string;
  /** What to print instead of scanning, given with --help or --version. */
  show?: "help" | "version";
}

/** Reads the value of --max-branches and checks that it is a positive whole number. */
function readMaxBranches(value: string | undefined): number {
  const maxBranches = Number(value);
  if (!Number.isInteger(maxBranches) || maxBranches < 1) {
    throw new RangeError("--max-branches needs a whole number of at least 1.");
  }
  return maxBranches;
}

/** Reads the value of --path and checks that a folder was given, not the next option. */
function readPath(value: string | undefined): string {
  if (value === undefined || value === "" || value.startsWith("-")) {
    throw new RangeError("--path needs a folder.");
  }
  return value;
}

/** The options that take a value, which may be written as `--name value` or `--name=value`. */
const VALUE_OPTIONS = new Set(["--max-branches", "--path"]);

/** Splits `--name=value` into `--name` and `value` for the options that take a value, and keeps every other argument. */
function splitEqualSigns(argumentsList: string[]): string[] {
  const split: string[] = [];
  for (const argument of argumentsList) {
    const equalSign = argument.indexOf("=");
    if (equalSign > 0 && VALUE_OPTIONS.has(argument.slice(0, equalSign))) {
      split.push(argument.slice(0, equalSign), argument.slice(equalSign + 1));
    } else {
      split.push(argument);
    }
  }
  return split;
}

/** Reads the command line arguments, or throws a RangeError with the usage when they are wrong. */
export function parseArguments(rawArguments: string[]): CommandLine {
  const argumentsList = splitEqualSigns(rawArguments);
  const commandLine: CommandLine = { target: "", format: "text" };
  for (let index = 0; index < argumentsList.length; index += 1) {
    const argument = argumentsList[index];
    if (argument === "--help" || argument === "-h") {
      return { target: "", format: "text", show: "help" };
    } else if (argument === "--version" || argument === "-V") {
      return { target: "", format: "text", show: "version" };
    } else if (argument === "--json" || argument === "--sarif") {
      commandLine.format = argument === "--json" ? "json" : "sarif";
    } else if (argument === "--max-branches") {
      index += 1;
      commandLine.maxBranches = readMaxBranches(argumentsList[index]);
    } else if (argument === "--path") {
      index += 1;
      commandLine.path = readPath(argumentsList[index]);
    } else if (commandLine.target === "" && argument !== undefined && !argument.startsWith("-")) {
      commandLine.target = argument;
    } else if (String(argument).startsWith("-")) {
      throw new RangeError(`Unknown option "${argument}".\n${USAGE}`);
    } else {
      throw new RangeError(`Only one target is scanned at a time, but "${argument}" comes after "${commandLine.target}".\n${USAGE}`);
    }
  }
  if (commandLine.path !== undefined && commandLine.maxBranches !== undefined) {
    throw new RangeError(`--max-branches only applies to a GitHub owner or repository, not to --path.\n${USAGE}`);
  }
  const hasOneTarget = (commandLine.target === "") !== (commandLine.path === undefined);
  if (!hasOneTarget) {
    throw new RangeError(USAGE);
  }
  return commandLine;
}

/** Writes the scan result in the format chosen on the command line. */
export function formatResult(result: ScanResult, format: CommandLine["format"], useColor = false): string {
  if (format === "json") {
    return formatJson(result.findings);
  }
  if (format === "sarif") {
    return formatSarif(result.findings, VERSION);
  }
  return formatText(result.findings, result.scannedRepositories, useColor);
}

/** The streams the command writes to, replaceable in tests. */
export interface Output {
  write: (text: string) => void;
  error: (text: string) => void;
  /** Tells whether the text report may use terminal colors. */
  useColor?: boolean;
}

/** Builds the scan options from the command line and the token found in the environment. */
export function buildScanOptions(commandLine: CommandLine, environment: NodeJS.ProcessEnv): ScanOptions {
  const options: ScanOptions = {};
  const token = environment.GITHUB_TOKEN ?? environment.GH_TOKEN;
  if (token !== undefined) {
    options.token = token;
  }
  if (commandLine.maxBranches !== undefined) {
    options.maxBranches = commandLine.maxBranches;
  }
  return options;
}

/** Scans the local folder given with --path, or the GitHub owner or repository given as target. */
async function scanTarget(commandLine: CommandLine, environment: NodeJS.ProcessEnv): Promise<ScanResult> {
  if (commandLine.path !== undefined) {
    const findings = await scanDirectory(commandLine.path);
    return { findings, scannedRepositories: 1 };
  }
  const options = buildScanOptions(commandLine, environment);
  return scan(commandLine.target, options);
}

/** Runs the command and returns its exit code; errors are written, never thrown. */
export async function run(argumentsList: string[], environment: NodeJS.ProcessEnv, output: Output): Promise<number> {
  try {
    const commandLine = parseArguments(argumentsList);
    if (commandLine.show !== undefined) {
      output.write(commandLine.show === "help" ? USAGE : `wormsign ${VERSION}`);
      return EXIT_CLEAN;
    }
    const result = await scanTarget(commandLine, environment);
    output.write(formatResult(result, commandLine.format, output.useColor === true));
    const hasWormSign = result.findings.some(isWormSign);
    return hasWormSign ? EXIT_FINDINGS : EXIT_CLEAN;
  } catch (error) {
    output.error(error instanceof Error ? error.message : String(error));
    return EXIT_ERROR;
  }
}

/** Writes a text to the standard output. */
function writeToStandardOutput(text: string): void {
  process.stdout.write(`${text}\n`);
}

/** Writes a text to the standard error. */
function writeToStandardError(text: string): void {
  process.stderr.write(`${text}\n`);
}

/** Tells whether this file is the one started by node, and not a file imported by a test. */
export function isMainModule(moduleUrl: string, startedFile: string | undefined): boolean {
  if (startedFile === undefined) {
    return false;
  }
  return realpathSync(startedFile) === fileURLToPath(moduleUrl);
}

/** Tells whether to color the report: only on a terminal, and never when NO_COLOR is set (https://no-color.org). */
export function shouldUseColor(isTerminal: boolean | undefined, environment: NodeJS.ProcessEnv): boolean {
  const colorIsRefused = environment.NO_COLOR !== undefined && environment.NO_COLOR !== "";
  return isTerminal === true && !colorIsRefused;
}

/** Starts the command with the real arguments, environment and streams, and sets the exit code. */
export async function main(): Promise<void> {
  const useColor = shouldUseColor(process.stdout.isTTY, process.env);
  const output = { write: writeToStandardOutput, error: writeToStandardError, useColor };
  process.exitCode = await run(process.argv.slice(2), process.env, output);
}

if (isMainModule(import.meta.url, process.argv[1])) {
  await main();
}
