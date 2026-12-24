// The terminal UI opened by `aio` (spec 08.01.00): home screen, run screen, keyboard.
// It only calls the application core; leaving it never affects a run.
import { setTimeout as sleep } from "node:timers/promises";
import type { Aio, Overview, Reply } from "../app/service.mts";
import { oneLine } from "../ui/format.mts";
import { paint, renderHome, renderRun, selectableRows, type Line, type RunScreen } from "./render.mts";

export type Terminal = {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write(text: string): unknown;
  on(event: "resize", listener: () => void): unknown;
  off(event: "resize", listener: () => void): unknown;
};

export type Keyboard = {
  isTTY?: boolean;
  setRawMode?(raw: boolean): unknown;
  on(event: "data", listener: (data: Buffer | string) => void): unknown;
  off(event: "data", listener: (data: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
};

export type TuiOptions = {
  stdout: Terminal;
  stdin: Keyboard;
  cwd: string;
  /** Refresh interval. */
  pollMs?: number;
  openUrl?: (url: string) => void;
  now?: () => number;
};

const ENTER_SCREEN = "\x1b[?1049h\x1b[?25l";
const LEAVE_SCREEN = "\x1b[?25h\x1b[?1049l";

const KEYS: Record<string, string> = {
  "\x1b[A": "up",
  "\x1bOA": "up",
  "\x1b[B": "down",
  "\x1bOB": "down",
  "\x1b[D": "left",
  "\x1bOD": "left",
  "\x1b[C": "right",
  "\x1bOC": "right",
  "\x1b[5~": "pageup",
  "\x1b[6~": "pagedown",
  "\x1b[H": "home",
  "\x1b[F": "end",
  "\r": "enter",
  "\n": "enter",
  "\x1b": "escape",
  "\x7f": "backspace",
  "\b": "backspace",
  "\x03": "interrupt",
};

type Prompt = { label: string; value: string; submit: (value: string) => Promise<void> };
type Confirm = { label: string; action: () => Promise<void> };
type Screen = { name: "home" } | { name: "run"; runId: string; data?: RunScreen };

export async function runTui(aio: Aio, { stdout, stdin, cwd, pollMs = 1000, openUrl, now = Date.now }: TuiOptions): Promise<number> {
  let screen: Screen = { name: "home" };
  let overview: Overview | undefined;
  let selected = 0;
  let prompt: Prompt | undefined;
  let confirm: Confirm | undefined;
  let notice: Line | undefined;
  const stop = new AbortController();
  let wake = new AbortController();
  const size = () => ({ columns: stdout.columns ?? 80, rows: stdout.rows ?? 24 });

  function draw(): void {
    const bottom: Line | undefined = prompt
      ? { text: `${prompt.label} ${prompt.value}█   (⏎ send · esc cancel)`, style: "title" }
      : confirm
        ? { text: `${confirm.label} (y/n)`, style: "alert" }
        : notice;
    if (screen.name === "run") {
      if (!screen.data) return void stdout.write(paint([{ text: "Loading…", style: "dim" }]));
      stdout.write(paint(renderRun(screen.data, size(), { now: now(), ...(bottom && { notice: bottom }) })));
    } else if (overview) stdout.write(paint(renderHome(overview, selected, size(), { now: now(), ...(bottom && { notice: bottom }) })));
    else stdout.write(paint([{ text: "aio", style: "title" }, { text: "Loading…", style: "dim" }]));
  }

  async function refresh(): Promise<void> {
    try {
      if (screen.name === "home") {
        overview = await aio.overview({ limit: 40 });
        selected = Math.min(selected, Math.max(0, selectableRows(overview).length - 1));
      } else {
        const current = screen;
        const [{ view, graph }, agent] = await Promise.all([aio.run(current.runId), aio.activeAgent(current.runId)]);
        if (screen === current) current.data = { view, ...(graph && { graph }), agent, logOffset: current.data?.logOffset ?? 0 };
      }
    } catch (error) {
      notice = { text: oneLine((error as Error).message), style: "error" };
    }
  }

  /** Runs an action with a notice meanwhile, then shows its outcome. */
  async function act(busy: string, action: () => Promise<string | void>): Promise<void> {
    notice = { text: busy, style: "dim" };
    draw();
    try {
      const done = await action();
      notice = done ? { text: done } : undefined;
    } catch (error) {
      notice = { text: oneLine((error as Error).message), style: "error" };
    }
    await refresh();
    draw();
  }

  function openRun(runId: string): void {
    screen = { name: "run", runId };
    notice = undefined;
    wake.abort();
  }

  const goHome = () => {
    screen = { name: "home" };
    notice = undefined;
    wake.abort();
  };

  const quit = () => stop.abort();

  function onPrompt(key: string, raw: string): void {
    const current = prompt!;
    if (key === "escape" || key === "interrupt") prompt = undefined;
    else if (key === "backspace") current.value = [...current.value].slice(0, -1).join("");
    else if (key === "enter") {
      prompt = undefined;
      void current.submit(current.value);
    } else if (!raw.startsWith("\x1b")) current.value += raw.replace(/[\x00-\x1f\x7f]/g, "");
    draw();
  }

  function onHome(key: string): void {
    const rows = overview ? selectableRows(overview) : [];
    const row = rows[selected];
    switch (key) {
      case "up":
      case "k":
        selected = Math.max(0, selected - 1);
        break;
      case "down":
      case "j":
        selected = Math.min(Math.max(0, rows.length - 1), selected + 1);
        break;
      case "enter":
      case "right":
        if (row?.kind === "run") return openRun(row.run.id);
        if (row?.kind === "workflow") {
          const { key: name } = row.workflow;
          prompt = {
            label: `Input of ${name} (JSON):`,
            value: "{}",
            submit: (value) =>
              act(`Starting ${name}…`, async () => {
                let input: unknown;
                try {
                  input = JSON.parse(value || "{}");
                } catch (error) {
                  throw new Error(`The input is not valid JSON: ${(error as Error).message}`);
                }
                openRun(await aio.start(name, input, { cwd }));
              }),
          };
        }
        break;
      case "s":
        if (overview?.daemon.state === "stopped") void act("Starting the daemon…", async () => (await aio.startDaemon(), "Daemon started."));
        return;
      case "w":
        void act("Opening the web view…", async () => {
          const url = await aio.openWeb(row?.kind === "run" ? row.run.id : undefined);
          openUrl?.(url);
          return url;
        });
        return;
    }
    draw();
  }

  function onRun(key: string): void {
    if (screen.name !== "run") return;
    const { runId, data } = screen;
    const page = Math.max(1, Math.floor(size().rows / 2));
    const pending = data?.view.pending ?? [];
    const approval = pending.find((p) => p.kind === "approval");
    const question = pending.find((p) => p.kind === "question");
    const send = (reply: Reply, stepId: string, done: string) => act("Sending…", async () => {
      const sent = await aio.reply(runId, reply, stepId);
      return sent.received ? done : `${done} The run has not resumed yet.`;
    });
    switch (key) {
      case "escape":
      case "left":
      case "backspace":
        return goHome();
      case "pageup":
        if (data) data.logOffset += page;
        break;
      case "pagedown":
        if (data) data.logOffset = Math.max(0, data.logOffset - page);
        break;
      case "end":
      case "f":
        if (data) data.logOffset = 0;
        break;
      case "a":
        if (approval) return void send({ kind: "approval", decision: "approve" }, approval.stepId, `Approved ${approval.stepId}.`);
        break;
      case "r":
        if (approval) {
          prompt = {
            label: `Reject ${approval.stepId}, reason (optional):`,
            value: "",
            submit: (comment) => send({ kind: "approval", decision: "reject", ...(comment && { comment }) }, approval.stepId, `Rejected ${approval.stepId}.`),
          };
        }
        break;
      case "t":
        if (question) {
          prompt = { label: `Answer to ${question.stepId}:`, value: "", submit: (answer) => send({ kind: "question", answer }, question.stepId, `Answered ${question.stepId}.`) };
        }
        break;
      case "c":
        if (data && !pending.length && (data.view.run.status === "running" || data.view.run.status === "queued")) {
          confirm = { label: "Cancel this run?", action: () => act("Cancelling…", async () => ((await aio.cancel(runId)) === "cancelled" ? "Run cancelled." : "Cancellation requested.")) };
        }
        break;
      case "w":
        void act("Opening the web view…", async () => {
          const url = await aio.openWeb(runId);
          openUrl?.(url);
          return url;
        });
        return;
    }
    draw();
  }

  const onKey = (data: Buffer | string) => {
    const raw = String(data);
    const key = KEYS[raw] ?? raw;
    if (prompt) return onPrompt(key, raw);
    if (confirm) {
      const { action } = confirm;
      confirm = undefined;
      if (key === "y" || key === "Y") void action();
      else draw();
      return;
    }
    if (key === "q" || key === "Q" || key === "interrupt") return quit();
    if (screen.name === "home") onHome(key);
    else onRun(key);
  };
  const onResize = () => draw();

  process.on("SIGTERM", quit);
  process.on("SIGHUP", quit);
  stdout.write(ENTER_SCREEN);
  stdin.setRawMode?.(true);
  stdin.on("data", onKey);
  stdin.resume();
  stdout.on("resize", onResize);
  try {
    draw();
    while (!stop.signal.aborted) {
      await refresh();
      if (stop.signal.aborted) break;
      draw();
      wake = new AbortController();
      await sleep(pollMs, undefined, { signal: AbortSignal.any([stop.signal, wake.signal]) }).catch(() => {});
    }
  } finally {
    stdout.off("resize", onResize);
    stdin.off("data", onKey);
    stdin.setRawMode?.(false);
    stdin.pause();
    stdout.write(LEAVE_SCREEN);
    process.off("SIGTERM", quit);
    process.off("SIGHUP", quit);
  }
  return 0;
}
