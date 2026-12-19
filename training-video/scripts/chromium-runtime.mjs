// Local-only Chromium launch configuration for disposable UI verification/recording.
// SPARTICUZ_USE_BUNDLED_LIBS=YES explicitly extracts the npm package's AL2023
// libraries on non-Amazon sandboxes that lack Chromium's shared-library dependencies.
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

export async function chromiumLaunchOptionsFromEnv(env = process.env) {
  let executablePath = env.CHROMIUM_EXECUTABLE || undefined;
  let args = ["--no-sandbox", "--disable-dev-shm-usage"];
  let bundledLibraryPath = null;
  if (env.SPARTICUZ_CHROMIUM_MODULE) {
    const modulePath = path.resolve(env.SPARTICUZ_CHROMIUM_MODULE);
    const runtime = await import(pathToFileURL(modulePath).href);
    const chromiumPackage = runtime.default;
    if (env.SPARTICUZ_USE_BUNDLED_LIBS === "YES") {
      const archive = path.resolve(path.dirname(modulePath), "../bin/al2023.tar.br");
      if (!fs.existsSync(archive)) throw new Error(`Bundled Chromium library archive not found: ${archive}`);
      if (typeof runtime.inflate !== "function" || typeof runtime.setupLambdaEnvironment !== "function") {
        throw new Error("The configured Chromium package does not expose inflate/setupLambdaEnvironment");
      }
      await runtime.inflate(archive);
      bundledLibraryPath = path.join(tmpdir(), "al2023", "lib");
      runtime.setupLambdaEnvironment(bundledLibraryPath);
    }
    executablePath = await chromiumPackage.executablePath();
    args = chromiumPackage.args;
  }
  return { executablePath, args, bundledLibraryPath };
}
