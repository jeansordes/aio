const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { version: CURRENT_VERSION } = require("../package.json");
const { getDevBuildInfo } = require("./build-info");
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
     aio - run AI agent workflows in the background and follow them

SYNOPSIS
     aio
     aio web [run]
     aio mcp [--allow-reply]
     aio run <workflow> [json | --input <file|->]
     aio init [--example goal|implement|scripts|approval] [--force]
     aio daemon start | stop | status | run | install
     aio update | help | version

     Scripting: aio ls | status [run] | logs <run> [step] [-f] | graph [workflow]
                aio reply <run> approve|reject|answer ... | cancel <run>
                aio project ls | rm <path|name>

DESCRIPTION
     Workflows are TypeScript files in .aio/workflows/ of a project. A
     background daemon runs them; any interface can be closed without
     affecting a run.

     aio opens the terminal interface: workflows in progress (those
     waiting for you first), the workflows you can start and the recent
     runs. Open a run to see its steps and the agent at work, approve,
     reject or answer it. aio web shows the same in a browser.

     Model profiles live in $XDG_CONFIG_HOME/aio/model-profiles.yaml
     (default ~/.config/aio), notifications in config.yaml next to it.

COMMANDS
     aio
             Open the terminal interface. Without a terminal, print this help.
             Home: arrows to move, Enter to open a run or start a workflow,
             w for the web view, s to start the daemon, q to quit.
             Run: a approve, r reject, t answer, c cancel, PgUp/PgDn logs,
             Esc back.

     web [run] [--no-open]
             Start the web view and open it on a run or on the home page:
             runs over their workflow graph, live agent output, start,
             approve, reject, answer and cancel. It stays in the foreground
             until Ctrl-C; when it already runs, it is only opened (w in the
             terminal interface starts it in the background). It listens on
             127.0.0.1:8290 (AIO_HOST, to a tailnet IP for instance, and
             AIO_PORT_WEB change it); it has no authentication: never expose
             it publicly.

     run <workflow> [json], run <workflow> --input <file|->
             Start a workflow with a JSON object as input and print the run
             ID. <workflow> is an ID of the current project or <project>/<id>.

     mcp [--allow-reply]
             Serve aio to an MCP client on stdio, so that an agent (Claude
             Code, Codex, Claude Desktop) can list workflows and runs, start
             and cancel them, and follow a run live. Replies to approvals
             and questions stay yours unless --allow-reply is given.
             Claude Code: claude mcp add aio -- aio mcp

     init [--example goal|implement|scripts|approval] [--force]
             Create .aio/workflows in the current directory with an example
             workflow (default: goal) and editor types.

     daemon start|stop|status|run|install
             Manage the daemon that runs the workflows. run stays in the
             foreground; install writes a systemd or launchd user service.
             Agent logs are kept AIO_LOG_RETENTION_DAYS days (14).

     update
             Check for an update and apply it to supported global installs.
             AIO_NO_UPDATE_CHECK=1 disables automatic startup checks.

SCRIPTING
     ls [--limit <n>]          projects, workflows and recent runs
     status [run]              steps, pending requests and result of a run
     logs <run> [step] [-f]    agent logs; -f follows them until the run ends
     reply <run> approve|reject [-m <comment>] [--step <step>]
     reply <run> answer <text> [--step <step>]
                               reply to a pending approval or question
     cancel <run>              no further step starts
     graph [workflow]          steps, conditions and loops of the workflows,
                               read from their source
     project ls | rm <path|name>
                               registered projects (a directory containing
                               .aio/ registers when aio runs inside it)

     Every command accepts -h or --help.

EXAMPLES
     aio
     aio init && aio daemon start
     aio run goal '{"goal": "Add a dark mode"}'
     aio reply 01JABC approve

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

const V3_COMMANDS = ["init", "daemon", "run", "web", "ls", "status", "logs", "reply", "cancel", "project", "graph", "mcp"];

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
    argv[0] === "update" || wantsVersionOnly(argv) || (argv[0] === "daemon" && argv[1] === "run") ||
    // An MCP client waits for its first answer, and stdout carries only protocol messages.
    argv[0] === "mcp";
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
    return runV3Command([], options);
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

  throw new Error(`Unknown command: ${command}. Run aio --help.`);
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
