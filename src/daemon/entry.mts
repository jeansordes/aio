// Process entry of the background daemon.
import { runDaemon } from "./run.mts";

try {
  process.exit(await runDaemon());
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
