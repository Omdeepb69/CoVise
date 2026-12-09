// Child process for the lock test: appends records to the fault record as fast as it can.
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readChaosState, updateChaosState, type Fault } from "../src/index.js";

/** The same change without the lock: the test's control, to show the lock is what keeps writes. */
function unlockedUpdate(root: string, change: (f: Fault[]) => { faults: Fault[]; result: undefined }): void {
  const { faults } = change(readChaosState(root));
  const tmp = join(root, `.covise/chaos.json.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify({ faults }));
  renameSync(tmp, join(root, ".covise/chaos.json"));
}

const [root, tag, count, start, locked] = process.argv.slice(2) as [string, string, string, string, string?];
// All writers start at the same moment, so their writes overlap.
while (Date.now() < Number(start)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
const update = locked === "unlocked" ? unlockedUpdate : updateChaosState;
for (let i = 0; i < Number(count); i++) {
  update(root, (faults) => ({
    faults: [...faults, { id: `${tag}-${i}`, kind: "pause", node: `${tag}-${i}`, summary: "x", startedAt: 0, expiresAt: 0, containers: [], by: process.pid }],
    result: undefined,
  }));
}
