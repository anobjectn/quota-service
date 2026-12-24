import pkg from "../package.json";

/** The one version string. `package.json` is the only source file a release edits. */
export const VERSION: string = pkg.version;
