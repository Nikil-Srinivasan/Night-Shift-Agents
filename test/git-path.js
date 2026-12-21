import { existsSync } from "node:fs";

// The tests run git from a fixed system folder, never from whatever PATH points at, which a user could change.
const FOLDERS = ["/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"];

export const GIT = FOLDERS.map((folder) => `${folder}/git`).find((path) => existsSync(path));
if (!GIT) throw new Error(`The tests need git in one of ${FOLDERS.join(", ")}`);
