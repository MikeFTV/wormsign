import type { Finding } from "./types.js";
/** The branch name written in findings that come from a local folder, which has no branch. */
export declare const LOCAL_BRANCH = "working tree";
/** The largest file read, so that a huge file planted in the folder cannot exhaust the memory. */
export declare const LARGEST_LOCAL_FILE_BYTES = 1000000;
/** How many folders deep below a rules folder the walk goes, so that a planted tree cannot keep it busy. */
export declare const DEEPEST_RULE_FOLDER = 8;
/** How many entries of each rules folder the walk reads at most. */
export declare const MOST_RULE_ENTRIES = 1000;
/**
 * Scans the agent configuration and instruction files of a local folder with the same file rules as the API scan.
 * Nothing is run. A symbolic link is read only when it leads to a file inside the folder, and the file is checked
 * under the path of the link, which is the path the agent reads.
 */
export declare function scanDirectory(folder: string): Promise<Finding[]>;
