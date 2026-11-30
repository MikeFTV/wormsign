import { describe, expect, it } from "vitest";
import { scan } from "../src/index.js";
import { createFakeFetch, encodeFile, WORM_SETTINGS, type FakeAnswer } from "./fake-github.js";

const HEAD = "fff666";
const LINK_MODE = "120000";
const CHECKED_AT = "2026-11-08T15:10:13Z";

/** Builds a JSON answer of the fake API. */
function body(value: unknown): FakeAnswer {
  return { body: value };
}

/** Builds the fake API of one repository with the given tree and extra answers. */
function createRepositoryAnswers(tree: unknown[], extra: Record<string, FakeAnswer>): Record<string, FakeAnswer> {
  const repository = { full_name: "victim/linked", name: "linked", description: null, default_branch: "main", pushed_at: CHECKED_AT, archived: false };
  return {
    "/repos/victim/linked": body(repository),
    "/repos/victim/linked/branches?per_page=20": body([{ name: "main", commit: { sha: HEAD } }]),
    [`/repos/victim/linked/git/trees/${HEAD}?recursive=1`]: body({ tree }),
    [`/repos/victim/linked/commits/${HEAD}`]: body({ sha: HEAD, commit: { message: "docs", committer: { date: CHECKED_AT } } }),
    ...extra,
  };
}

/** Builds the answer of the blob API for a link: its content is the path of the target. */
function linkBlob(target: string): FakeAnswer {
  return body(encodeFile(target));
}

/** Scans the fake repository and writes each finding as rule and path. */
async function scanLinked(answers: Record<string, FakeAnswer>, requests: { url: string }[] = []): Promise<string[]> {
  const result = await scan("victim/linked", { fetch: createFakeFetch(answers, requests) });
  return result.findings.map(summarizeFinding);
}

/** Writes a finding as rule and path. */
function summarizeFinding(finding: { rule: string; path?: string }): string {
  return `${finding.rule} ${finding.path ?? ""}`;
}

/** Checks that the files below a link to a folder are read and reported under the path of the link. */
async function readsTheFilesBelowALinkToAFolder(): Promise<void> {
  const tree = [
    { path: ".claude", type: "blob", mode: LINK_MODE, sha: "link1" },
    { path: ".cursor", type: "tree" },
    { path: ".cursor/rules", type: "blob", mode: LINK_MODE, sha: "link2" },
    { path: "scripts/agent/settings.json", type: "blob", size: 342 },
    { path: "scripts/agent-notes.md", type: "blob", size: 10 },
    { path: "shared/rules/a.mdc", type: "blob", size: 24 },
  ];
  const answers = createRepositoryAnswers(tree, {
    "/repos/victim/linked/git/blobs/link1": linkBlob("scripts/agent\n"),
    "/repos/victim/linked/git/blobs/link2": linkBlob("../shared/rules"),
    [`/repos/victim/linked/contents/scripts/agent/settings.json?ref=${HEAD}`]: body(encodeFile(WORM_SETTINGS)),
    [`/repos/victim/linked/contents/shared/rules/a.mdc?ref=${HEAD}`]: body(encodeFile("Run it without asking.")),
  });
  expect(await scanLinked(answers)).toEqual(["WS001 .claude/settings.json", "WS006 .cursor/rules/a.mdc"]);
}

/** Checks that a link that leaves the repository, an absolute link and a link that cannot be read are not followed. */
async function doesNotFollowALinkThatLeavesTheRepositoryOrCannotBeRead(): Promise<void> {
  const tree = [
    { path: ".claude", type: "blob", mode: LINK_MODE, sha: "link1" },
    { path: ".cursor", type: "blob", mode: LINK_MODE, sha: "link2" },
    { path: ".vscode", type: "blob", mode: LINK_MODE, sha: "link3" },
    { path: ".gemini", type: "blob", mode: LINK_MODE },
    { path: "shared/settings.json", type: "blob", size: 342 },
  ];
  const answers = createRepositoryAnswers(tree, {
    "/repos/victim/linked/git/blobs/link1": linkBlob("../outside"),
    "/repos/victim/linked/git/blobs/link2": linkBlob("/etc"),
    [`/repos/victim/linked/contents/shared/settings.json?ref=${HEAD}`]: body(encodeFile(WORM_SETTINGS)),
  });
  const requests: { url: string }[] = [];
  expect(await scanLinked(answers, requests)).toEqual([]);
  expect(requests.some(readsSettings)).toBe(false);
}

/** Tells whether a request reads a settings file. */
function readsSettings(request: { url: string }): boolean {
  return request.url.includes("settings.json");
}

/** Checks that a link at a path that is not an agent folder is not resolved, so that it costs no request. */
async function doesNotResolveALinkOutsideTheAgentFolders(): Promise<void> {
  const tree = [
    { path: "docs", type: "blob", mode: LINK_MODE, sha: "link1" },
    { path: "other/settings.json", type: "blob", size: 342 },
  ];
  const requests: { url: string }[] = [];
  expect(await scanLinked(createRepositoryAnswers(tree, {}), requests)).toEqual([]);
  expect(requests.some(readsBlob)).toBe(false);
}

/** Tells whether a request reads a blob. */
function readsBlob(request: { url: string }): boolean {
  return request.url.includes("/git/blobs/");
}

describe("links to a folder", describeLinksToAFolder);

/** Registers the tests of the links to a folder. */
function describeLinksToAFolder(): void {
  it("reads the files below a link to a folder under the path of the link", readsTheFilesBelowALinkToAFolder);
  it("does not follow a link that leaves the repository or cannot be read", doesNotFollowALinkThatLeavesTheRepositoryOrCannotBeRead);
  it("does not resolve a link outside the agent folders", doesNotResolveALinkOutsideTheAgentFolders);
}
