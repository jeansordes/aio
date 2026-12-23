const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { version: CURRENT_VERSION } = require("../package.json");
const { getDevBuildInfo } = require("./build-info");
const { runInteractive } = require("./interactive");
const {
  compareVersions,
  detectInstallContext,
  formatPassiveUpdateMessage,
  formatUnsupportedInstallUpdateMessage,
  getLatestVersion,
  getUpdateCommand,
  installUpdate,
  isUpdateCheckDisabled,
  promptForUpdate,
  shouldOfferUpdate,
  shouldShowPassiveUpdateNotice,
} = require("./update");

const PACKAGE_NAME = "@jeansordes/aio";

/**
 * @param {{ commit: string | null, dirty: boolean, committedAt: string } | null} devInfo
 */
function formatHelpVersionSuffix(devInfo) {
  if (!devInfo) {
    return "";
  }
  const date = devInfo.committedAt ? String(devInfo.committedAt).slice(0, 10) : "";
  const dirtyPart = devInfo.dirty ? ", dirty" : "";
  if (devInfo.commit) {
    const datePart = date ? `, ${date}` : "";
    return ` (dev ${devInfo.commit}${datePart}${dirtyPart})`;
  }
  if (date) {
    return ` (dev built ${date}${dirtyPart})`;
  }
  return "";
}

/**
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {{ commit: string | null, dirty: boolean, committedAt: string } | null | undefined} [options.devInfo] pass null to omit dev suffix
 */
function getHelpText(options = {}) {
  const devInfo =
    options.devInfo !== undefined ? options.devInfo : getDevBuildInfo({ env: options.env ?? process.env });
  const versionSuffix = formatHelpVersionSuffix(devInfo);
  return `AIO(1)                          User commands                          AIO(1)

NAME
     aio - interactive Goals and agent-routed workflows

SYNOPSIS
     aio
     aio help | -h | --help
     aio version | -v | --version
     aio update
     aio init [--example goal|implement|scripts|approval] [--force]
     aio daemon start | stop | status | run | install
     aio project ls | rm <path|name>
     aio run <workflow> [json | --input <file|->]
     aio ls | status [run] | watch [run] | logs <run> [step] [--follow]
     aio approve | reject <run> [step] [-m <comment>]
     aio answer <run> [step] <text>
     aio cancel <run> | open [run] | graph [workflow]

DESCRIPTION
     In a terminal, aio opens keyboard menus for Workflow and Goal, followed
     by Resume, Settings, Version, Help, Update and Quit. Project workflows
     live in .aio/workflows/ and require version: 2. Goal creates an action,
     independent criterion validation and a correction loop. Scripts execute
     commands directly or select an authorized route from JSON output.

     Harness settings live in $XDG_CONFIG_HOME/aio/config.yaml, falling back
     to ~/.config/aio/config.yaml. Ordered model profiles live alongside it
     in model-profiles.yaml. Actions default to mid; routes default to low.
     Settings edits profiles and their CLI/model fallback order. Sessions
     snapshot those choices; new sessions archive prior work without migration.
     No arguments without a terminal prints this help.

COMMANDS
     aio
             Open the interactive menu. Use arrows and Enter to select, Esc
             to return. Goal offers Add/Edit/Delete/Finish for success criteria.
             During execution, arrows inspect numbered nodes independently
             of the active node; f returns to it, PgUp/PgDn scroll details.
             p pauses after the invocation; q or Ctrl-C stops the process and
             its tools. Text entry treats q as text. Resume accepts guidance.
             Model fallback is visible and limited to recognized availability,
             quota and rate-limit failures. Script errors pause for the user.

     help, -h, --help
             Print this help.

     version, -v, --version
             Print version and installation details.

     update
             Check for an update and apply it to supported global installs.
             Other installations receive manual update instructions.
             AIO_NO_UPDATE_CHECK=1 disables automatic startup checks.

     init [--example goal|implement|scripts|approval] [--force]
             Create .aio/workflows in the current directory with an example
             workflow (default: goal) and editor types, and register the
             project. Existing files are kept unless --force is given.

     daemon start|stop|status|run|install
             Manage the v3 daemon (Redis, Inngest and the worker running
             .aio/workflows/*.ts). run stays in the foreground; install
             writes a systemd or launchd user service. The web UI listens on
             127.0.0.1; AIO_HOST changes the address (a tailnet IP, for
             instance). The UI has no authentication: never expose it
             publicly. Agent logs are kept AIO_LOG_RETENTION_DAYS days (14).

     project ls, project rm <path|name>
             List or remove registered projects. Running these or daemon
             commands inside a directory containing .aio/ registers it.

     run <workflow> [json], run <workflow> --input <file|->
             Start a v3 workflow with a JSON object as input and print the run
             ID. <workflow> is an ID of the current project or <project>/<id>.

     ls [--limit <n>]
             List projects, their workflows and recent runs.

     status [run]
             Show the steps, pending requests and result of a run (default:
             the latest one).

     watch [run]
             Follow a run live. q or Ctrl-C leaves without affecting it.

     logs <run> [step] [-f|--follow]
             Print the agent logs of a run; follow them until it ends.

     approve <run> [step] [-m <comment>], reject <run> [step] [-m <comment>]
     answer <run> [step] <text>
             Reply to a pending approval or question. The step may be omitted
             when only one is pending.

     cancel <run>
             Cancel a run. A step already executing is not interrupted.

     open [run]
             Open the web UI on a run or the run list and print its address.

     graph [workflow]
             Show the steps, conditions and loops of the workflows of the
             current project, or of one, read from their source without
             running them.
             These commands accept -h or --help.

EXAMPLES
     aio
     aio --help
     aio update

VERSION
     ${PACKAGE_NAME} ${CURRENT_VERSION}${versionSuffix}`;
}

function wantsHelpOnly(argv) {
  const c = argv[0];
  return c == null || c === "help" || c === "-h" || c === "--help";
}

function wantsVersionOnly(argv) {
  const c = argv[0];
  return c === "version" || c === "--version" || c === "-v";
}

/**
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.currentVersion]
 * @param {ReturnType<typeof detectInstallContext>} [options.installContext]
 * @param {{ commit: string | null, dirty: boolean, committedAt: string } | null} [options.devInfo]
 */
function formatVersionBlock(options = {}) {
  const env = options.env ?? process.env;
  const currentVersion = options.currentVersion ?? CURRENT_VERSION;
  const installContext = options.installContext ?? detectInstallContext({ env });
  const devInfo = options.devInfo !== undefined ? options.devInfo : getDevBuildInfo({ env });
  const lines = [
    `${PACKAGE_NAME} ${currentVersion}`,
    `install: ${installContext}${env.AIO_DEV === "1" ? " (dev)" : ""}`,
  ];
  if (devInfo) {
    const dirty = devInfo.dirty ? " (dirty)" : "";
    lines.push(`commit:  ${devInfo.commit ?? "unknown"}${dirty}`);
    if (devInfo.committedAt) {
      lines.push(`built:   ${devInfo.committedAt}`);
    }
  }
  return lines.join("\n");
}

function isDevMode(env) {
  return env.AIO_DEV === "1";
}

function resolveHelpText(options = {}) {
  const env = options.env ?? process.env;
  return getHelpText({ env });
}

const V3_COMMANDS = [
  "init", "daemon", "project", "run", "ls", "status", "logs", "watch", "cancel", "approve", "reject", "answer", "open", "graph",
];

async function runV3Command(argv, options = {}) {
  const entry = path.join(__dirname, "..", "dist", "cli", "main.mjs");
  if (!fs.existsSync(entry)) {
    throw new Error("aio v3 commands are not built. In a source checkout, run: npm run build");
  }
  const { runV3 } = await import(pathToFileURL(entry).href);
  const exitCode = await runV3(argv, { cwd: options.projectRoot, env: options.env, write: options.write });
  process.exitCode = exitCode;
  return { exitCode };
}

async function main(options = {}) {
  const argv = options.argv ?? process.argv.slice(2);
  const skipStartupUpdate =
    argv[0] === "update" || wantsVersionOnly(argv) || (argv[0] === "daemon" && argv[1] === "run");
  if (!skipStartupUpdate) {
    await maybeUpdate(options);
  }
  return routeCommand(argv, options);
}

async function maybeUpdate(options = {}) {
  const env = options.env ?? process.env;
  if (isUpdateCheckDisabled(env)) {
    return;
  }

  const latestVersion = options.latestVersion ?? getLatestVersion();
  const currentVersion = options.currentVersion ?? CURRENT_VERSION;
  const installContext = options.installContext ?? detectInstallContext();

  if (
    shouldOfferUpdate(latestVersion, {
      currentVersion,
      installContext,
      stdinIsTTY: options.stdinIsTTY ?? process.stdin.isTTY,
      stdoutIsTTY: options.stdoutIsTTY ?? process.stdout.isTTY,
    })
  ) {
    const accepted = await (options.promptForUpdate ?? promptForUpdate)(latestVersion, currentVersion);
    if (accepted) {
      const command = getUpdateCommand(installContext);

      if (!command) {
        console.log(resolveHelpText(options));
        return;
      }

      const result = (options.installUpdate ?? installUpdate)(command);

      if (result.status === 0) {
        console.log("");
        console.log(`Updated ${PACKAGE_NAME} to ${latestVersion}.`);
        console.log(`Please relaunch the app with: ${command.relaunch}`);
        process.exit(0);
      }

      console.error("");
      console.error(`Update failed. Please run: ${command.display}`);
      process.exit(result.status ?? 1);
    }
  } else if (
    !isDevMode(env) &&
    shouldShowPassiveUpdateNotice(latestVersion, {
      currentVersion,
      installContext,
      stderrIsTTY: options.stderrIsTTY ?? process.stderr.isTTY,
      env,
    })
  ) {
    const message = formatPassiveUpdateMessage(latestVersion, currentVersion);
    if (options.onPassiveUpdateNotice) {
      options.onPassiveUpdateNotice(message, { installContext });
    } else {
      console.error(message);
    }
  }
}

async function routeCommand(argv, options = {}) {
  if (wantsVersionOnly(argv)) {
    const text = formatVersionBlock(options);
    console.log(text);
    return { version: text };
  }

  const projectRoot = options.projectRoot ?? process.cwd();
  if (argv.length === 0 &&
      (options.stdinIsTTY ?? (options.stdin ?? process.stdin).isTTY) &&
      (options.stdoutIsTTY ?? (options.stdout ?? process.stdout).isTTY)) {
    return runInteractive({ ...options, projectRoot });
  }

  if (wantsHelpOnly(argv)) {
    const message = resolveHelpText(options);
    console.log(message);
    return { message };
  }

  const command = argv[0];

  if (command === "update") {
    return updatePackage(options);
  }

  if (V3_COMMANDS.includes(command)) {
    return runV3Command(argv, options);
  }

  throw new Error(`Unknown command: ${command}. Run aio to open the menu or aio --help.`);
}

function updatePackage(options = {}) {
  const write = options.write ?? console.log;
  const latestVersion = options.latestVersion ?? getLatestVersion();
  const currentVersion = options.currentVersion ?? CURRENT_VERSION;
  const installContext = options.installContext ?? detectInstallContext();

  if (!latestVersion) {
    throw new Error(`Could not check the latest ${PACKAGE_NAME} version.`);
  }

  if (compareVersions(latestVersion, currentVersion) <= 0) {
    write(`${PACKAGE_NAME} is already up to date (${currentVersion}).`);
    return {
      status: "up_to_date",
      currentVersion,
      latestVersion,
      installContext,
    };
  }

  const updateCommand = getUpdateCommand(installContext);
  if (!updateCommand) {
    write(formatUnsupportedInstallUpdateMessage(installContext, latestVersion));
    return {
      status: "unsupported_install_context",
      currentVersion,
      latestVersion,
      installContext,
    };
  }

  const result = (options.installUpdate ?? installUpdate)(updateCommand);
  if (result.status !== 0) {
    throw new Error(`Update failed. Please run: ${updateCommand.display}`);
  }

  write(`Updated ${PACKAGE_NAME} from ${currentVersion} to ${latestVersion}.`);
  write(`Please relaunch the app with: ${updateCommand.relaunch}`);
  return {
    status: "updated",
    currentVersion,
    latestVersion,
    installContext,
    command: updateCommand,
  };
}

module.exports = {
  formatVersionBlock,
  getHelpText,
  main,
  maybeUpdate,
  resolveHelpText,
  routeCommand,
  updatePackage,
  wantsVersionOnly,
};
