# Engine Independence

aio keeps its durable execution engine behind ports (hexagonal architecture). The core
(workflow API, helpers, CLI, daemon, notifications) depends only on aio-owned ports;
one adapter implements them on Inngest, the only code allowed to import it. Replacing
Inngest with a lighter engine (for instance an embedded library without a server)
means writing a new adapter, not changing workflows or commands. The adapter also owns
the engine's attack surface: by default its services are not reachable from other
machines.
