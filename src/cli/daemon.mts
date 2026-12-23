import { formatStatus, startDaemon, stopDaemon } from "../daemon/control.mts";
import { runDaemon } from "../daemon/run.mts";
import { installService } from "../daemon/service.mts";
import { daemonRunning, readState } from "../daemon/state.mts";
import type { CliContext } from "./main.mts";

export const DAEMON_USAGE = "Usage: aio daemon start|stop|status|run|install";

/** Returns the exit code. */
export async function daemonCommand(args: string[], { env, dataDir, write }: CliContext): Promise<number> {
  const [command, ...rest] = args;
  if (rest.length) throw new Error(DAEMON_USAGE);
  switch (command) {
    case "run":
      return runDaemon(env);
    case "start": {
      const { state, alreadyRunning } = await startDaemon(dataDir, env);
      write(`${alreadyRunning ? "The aio daemon is already running." : "aio daemon started."}\n${formatStatus(state, true)}`);
      return 0;
    }
    case "stop": {
      const outcome = await stopDaemon(dataDir);
      write(
        {
          stopped: "aio daemon stopped.",
          forced: "aio daemon did not stop in time and was killed.",
          cleaned: "The aio daemon was not running; stopped the processes it had left.",
          not_running: "The aio daemon is not running.",
        }[outcome],
      );
      return 0;
    }
    case "status": {
      const running = daemonRunning(dataDir);
      write(formatStatus(running ?? readState(dataDir), running !== undefined));
      return running ? 0 : 1;
    }
    case "install": {
      const { file, instructions } = installService({ dataDir, env });
      write([`Wrote ${file}`, ...instructions].join("\n"));
      return 0;
    }
    default:
      throw new Error(DAEMON_USAGE);
  }
}
