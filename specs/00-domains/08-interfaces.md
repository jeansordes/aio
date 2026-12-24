# Interfaces

aio is a headless core with interchangeable interfaces (hexagonal architecture, driving
side). The daemon runs workflows with no interface attached. An application core
(`src/app/`) holds every use case: list workflows and runs, inspect a run, follow its
logs, start a workflow, reply to a request, cancel, start the daemon. It depends on
ports implemented in one composition root (`src/aio.mts`). Two interfaces are first
class: the terminal UI opened by `aio`, and the web view opened by `aio web`. A few
commands remain for scripts, and `aio mcp` serves the same core to agents. Interfaces
call the core and nothing else, so a new one
(mobile, chat) is an adapter, not a rewrite.
