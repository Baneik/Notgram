import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, release, totalmem } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseEnv } from "node:util";
import { build } from "vite";

const root = resolve(import.meta.dirname, "..");
process.chdir(root);
if (process.platform !== "win32") throw new Error("Windows is required.");
const command = (exe, args, options = {}) => execFileSync(exe, args,
  { windowsHide: true, encoding: "utf8", ...options });
const git = (...args) => command("git.exe", args).trim();
if (git("status", "--porcelain")) throw new Error("Commit or isolate changes before measuring E2.");
const smoke = (...args) => command("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass",
  "-File", "scripts/native-smoke.ps1", ...args], { stdio: "inherit" });
const sha = path => createHash("sha256").update(readFileSync(path)).digest("hex");
const stamp = new Date().toISOString().replace(/[-:.]/g, "");
const dir = resolve(".native-smoke", "e2-" + stamp + "-" + git("rev-parse", "--short", "HEAD"));
const out = join(dir, "dist");
const exe = join(dir, "NotgramSmoke.exe");
const metadata = join(dir, "run.json");
const environment = parseEnv(readFileSync(".env", "utf8"));
if (!environment.NOTGRAM_API_ID || !environment.NOTGRAM_API_HASH ||
    environment.VITE_TELEGRAM_TRANSPORT !== "tauri") throw new Error("Check local native configuration.");
smoke("-Profile", "Clean", "-RunDirectory", dir);
const run = JSON.parse(readFileSync(metadata, "utf8").replace(/^\uFEFF/, ""));
const save = () => writeFileSync(metadata, JSON.stringify(run, null, 2));
const manifest = JSON.parse(readFileSync("scripts/tdlib/version.json", "utf8"));
mkdirSync(join(dir, "tdlib"));
for (const { file, sha256 } of manifest.runtime) {
  const target = join(dir, "tdlib", file);
  copyFileSync(join("src-tauri/tdlib", file), target);
  if (sha(target) !== sha256) throw new Error("Unexpected TDLib runtime.");
}

process.env.VITE_TELEGRAM_TRANSPORT = "tauri";
await build({
  plugins: [{
    name: "native-soak-entry",
    transformIndexHtml: {
      order: "pre",
      handler(html, ctx) {
        return ctx.path !== "/index.html" ? html : html.replace("</body>",
          '<script type="module" src="/scripts/native-soak-window.mjs"></script></body>');
      },
    },
  }],
  build: { outDir: out, emptyOutDir: false },
  logLevel: "warn",
});
const config = JSON.parse(readFileSync("src-tauri/tauri.smoke.conf.json", "utf8"));
if (config.identifier !== "dev.notgram.desktop.smoke") throw new Error("Invalid smoke identifier.");
// Tauri can parse an absolute Windows drive prefix as a URL scheme.
config.build = { beforeBuildCommand: "", frontendDist: relative("src-tauri", out).replaceAll("\\", "/") };
config.app = { windows: JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8")).app.windows };
config.app.windows[0].title = "Notgram Smoke · E2";
const configPath = join(dir, "tauri.e2.conf.json");
writeFileSync(configPath, JSON.stringify(config));
const target = resolve("src-tauri/target/native-soak");
command(process.execPath, ["node_modules/@tauri-apps/cli/tauri.js", "build", "--no-bundle",
  "--config", configPath, "--features", "native-soak", "--", "--locked", "--offline"], {
  stdio: "inherit",
  env: { ...process.env, CARGO_TARGET_DIR: target, NOTGRAM_API_ID: environment.NOTGRAM_API_ID,
    NOTGRAM_API_HASH: environment.NOTGRAM_API_HASH },
});
copyFileSync(join(target, "release/notgram.exe"), exe);
const entry = readFileSync(join(out, "index.html"), "utf8").match(/src="\/(assets\/main-[^"]+\.js)"/)?.[1];
if (!entry || !readFileSync(join(out, entry), "utf8").includes("native_soak") ||
    !readFileSync(exe).includes(entry)) throw new Error("Missing embedded soak entry.");
if (git("rev-parse", "HEAD") !== run.commit || git("status", "--porcelain")) {
  throw new Error("Source changed during build.");
}
Object.assign(run, {
  scenario: "E2", dataset: "test-pair-video-v1", tdlib: manifest.commit, exeSha256: sha(exe),
  system: { windows: release(), arch: process.arch, cpu: cpus()[0].model,
    logicalProcessors: cpus().length, totalBytes: totalmem() },
  runtimeLogRelativePath: relative(root, join(dir, "logs/notgram.log")),
  runtimeLogStartOffset: 0, startedAtUtc: new Date().toISOString(),
});
save();
console.log("Starting isolated Windows soak", relative(root, dir));
const child = spawn(exe, [], { cwd: dir, stdio: "ignore",
  env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--mute-audio --autoplay-policy=no-user-gesture-required" } });
const [code] = await once(child, "exit");
run.processExitCode = code;
run.endedAtUtc = new Date().toISOString();
save();
smoke("-Mode", "VerifySoak", "-RunDirectory", dir);
