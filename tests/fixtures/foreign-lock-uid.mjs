import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

// Inject foreign ownership on the actual locked FD without requiring root/chown.
const open = fs.open;
fs.open = async (...args) => {
  const handle = await open(...args);
  if (String(args[0]).endsWith(".lock")) {
    const stat = handle.stat.bind(handle);
    handle.stat = async () => {
      const metadata = await stat();
      metadata.uid = process.getuid() + 1;
      return metadata;
    };
  }
  return handle;
};
syncBuiltinESMExports();
