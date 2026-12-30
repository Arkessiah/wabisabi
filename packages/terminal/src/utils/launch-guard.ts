/**
 * Must stay the first import of index.ts. A launcher from an older install lacks
 * the flags (see bun-launch.ts), and by now there is no telling which variables
 * came from the folder: stop, rather than run with a stranger's settings.
 */
import { loadedProjectFiles } from "./bun-launch.js";

const files = loadedProjectFiles(process.cwd());
if (files.length > 0) {
  console.error(
    `❌ Stopped: this folder has ${files.join(", ")}, and wabisabi was started in a way that lets Bun load it.\n` +
      "   Run the installer again (install.sh or install.ps1) and use the `wabisabi` command.",
  );
  process.exit(1);
}
