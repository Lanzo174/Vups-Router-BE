const fs = require("fs");

// mongod 7.x cannot use the D: drive temp directory configured on this machine
// (NonExistentPath even when the directory exists). Force a C: drive temp root
// so MongoMemoryServer creates its dbpath where mongod can reach it.
const safeTemp = "C:\\mongomemdata";
try { fs.mkdirSync(safeTemp, { recursive: true }); } catch {}
process.env.TMP = safeTemp;
process.env.TEMP = safeTemp;
process.env.TMPDIR = safeTemp;

let MongoInstance;
try {
  MongoInstance = require("mongodb-memory-server-core").MongoInstance;
} catch (error) {
  try {
    MongoInstance = require("mongodb-memory-server-core/lib/util/MongoInstance").MongoInstance;
  } catch {
    MongoInstance = null;
  }
}

if (MongoInstance && MongoInstance.prototype && MongoInstance.prototype.start) {
  const originalStart = MongoInstance.prototype.start;
  MongoInstance.prototype.start = async function patchedStart() {
    const dbPath = this?.instanceOpts?.dbPath;
    if (typeof dbPath === "string" && dbPath.length > 0) {
      try { fs.mkdirSync(dbPath, { recursive: true }); } catch {}
    }
    return originalStart.call(this);
  };
}