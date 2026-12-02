import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const TAG_CHECK_STEP = /name: Check that the tag matches package\.json[\s\S]*?\n +run: (.+)\n/;
const { name: PACKAGE_NAME, version: PACKAGE_VERSION } = JSON.parse(readFileSync("package.json", "utf8")) as { name: string; version: string };
const TARBALL_PATTERN = /(?:subject-path: |"\$TAG" )(\S*?)\*\.tgz/g;

/** Runs the tag check of the release workflow in a shell, as GitHub Actions does, for the given tag. */
function runTagCheck(tag: string): void {
  const workflow = readFileSync(".github/workflows/release.yml", "utf8");
  const command = TAG_CHECK_STEP.exec(workflow)?.[1] ?? "exit 2";
  execFileSync("bash", ["-e", "-c", command], { env: { ...process.env, TAG: tag }, stdio: "pipe" });
}

/** Checks that the release workflow accepts the tag of the packaged version. */
function acceptsTheMatchingTag(): void {
  runTagCheck(`v${PACKAGE_VERSION}`);
}

/** Checks that the release workflow refuses any other tag. */
function refusesAnotherTag(): void {
  expect(runTagCheck.bind(null, "v0.0.0")).toThrow();
}

it("release workflow accepts the tag that matches package.json", acceptsTheMatchingTag);
it("release workflow refuses a tag that does not match package.json", refusesAnotherTag);

/** Checks that the files the release workflow signs and uploads match the name of the packed tarball. */
function signsAndUploadsThePackedTarball(): void {
  const workflow = readFileSync(".github/workflows/release.yml", "utf8");
  const tarball = `${PACKAGE_NAME.replace("@", "").replace("/", "-")}-${PACKAGE_VERSION}.tgz`;
  const patterns = [...workflow.matchAll(TARBALL_PATTERN)].map(readFirstGroup);
  expect(patterns).toHaveLength(2);
  /** Tells whether the packed tarball begins with the text that a workflow pattern requires. */
  function isCoveredBy(pattern: string): boolean {
    return tarball.startsWith(pattern);
  }
  expect(patterns.filter(isCoveredBy)).toHaveLength(2);
}

/** Reads the text captured by the first group of a match. */
function readFirstGroup(match: RegExpMatchArray): string {
  return match[1] ?? "";
}

it("release workflow signs and uploads the packed tarball", signsAndUploadsThePackedTarball);

/** Checks that the release publishes through the registry's trust in this workflow, with no stored token. */
function publishesWithoutAStoredToken(): void {
  const workflow = readFileSync(".github/workflows/release.yml", "utf8");
  expect(workflow).toContain("id-token: write");
  expect(workflow).not.toContain("secrets.");
}

it("release workflow publishes without a stored npm token", publishesWithoutAStoredToken);
