// `aio daemon install`: user service so the daemon starts at login.
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PORT_VARIABLES, stopTimeoutFromEnv } from "./settings.mts";

export const LAUNCHD_LABEL = "com.github.jeansordes.aio";

export type ServiceDefinition = {
  /** Node binary and arguments that run the daemon in the foreground. */
  command: string[];
  env: Record<string, string>;
  stopTimeoutMs: number;
  logFile: string;
};

/** The daemon needs the same PATH (redis-server, agent CLIs), directories and ports as this shell. */
export function serviceEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const names = ["PATH", "AIO_DATA_DIR", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "AIO_STOP_TIMEOUT_MS", "AIO_HOST", "AIO_LOG_RETENTION_DAYS", "AIO_ENGINE_ISOLATION", "AIO_PORT_WEB", "AIO_WEB_HOSTS", ...Object.values(PORT_VARIABLES)];
  return Object.fromEntries(names.flatMap((name) => (env[name] ? [[name, env[name]!]] : [])));
}

const quote = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;

export function renderSystemdUnit({ command, env, stopTimeoutMs }: ServiceDefinition): string {
  return `[Unit]
Description=aio daemon (Redis, Inngest and workflow worker)

[Service]
Type=simple
ExecStart=${command.map((part) => quote(part).replace(/\$/g, "$$$$")).join(" ")}
${Object.entries(env).map(([name, value]) => `Environment=${quote(`${name}=${value}`)}`).join("\n")}
Restart=on-failure
RestartSec=5
# Only the daemon gets SIGTERM: it stops the worker, then Inngest, then Redis.
KillMode=mixed
TimeoutStopSec=${Math.ceil(stopTimeoutMs / 1000) + 30}

[Install]
WantedBy=default.target
`;
}

const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function renderLaunchdPlist({ command, env, stopTimeoutMs, logFile }: ServiceDefinition): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${command.map((part) => `    <string>${xml(part)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([name, value]) => `    <key>${xml(name)}</key>\n    <string>${xml(value)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ExitTimeOut</key>
  <integer>${Math.ceil(stopTimeoutMs / 1000) + 30}</integer>
  <key>StandardOutPath</key>
  <string>${xml(logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(logFile)}</string>
</dict>
</plist>
`;
}

/** Writes the service file without enabling it. */
export function installService(options: {
  dataDir: string;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
}): { file: string; instructions: string[] } {
  const { dataDir, env, platform = process.platform, home = homedir() } = options;
  if (platform !== "linux" && platform !== "darwin") {
    throw new Error("aio daemon install supports Linux (systemd) and macOS (launchd) only.");
  }
  const definition: ServiceDefinition = {
    command: [process.execPath, fileURLToPath(new URL("../../bin/aio.js", import.meta.url)), "daemon", "run"],
    env: serviceEnv(env),
    stopTimeoutMs: stopTimeoutFromEnv(env),
    logFile: join(dataDir, "logs", "daemon.log"),
  };
  const configHome = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, ".config");
  const file =
    platform === "linux"
      ? join(configHome, "systemd", "user", "aio.service")
      : join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
  mkdirSync(dirname(file), { recursive: true });
  mkdirSync(join(dataDir, "logs"), { recursive: true, mode: 0o700 });
  writeFileSync(file, platform === "linux" ? renderSystemdUnit(definition) : renderLaunchdPlist(definition));
  const instructions =
    platform === "linux"
      ? [
          "Stop a daemon started by hand (aio daemon stop), then enable the service:",
          "  systemctl --user daemon-reload",
          "  systemctl --user enable --now aio.service",
          "To keep it running without an open session: loginctl enable-linger",
        ]
      : [
          "Stop a daemon started by hand (aio daemon stop), then load the agent:",
          `  launchctl bootstrap gui/$(id -u) "${file}"`,
        ];
  return { file, instructions };
}
