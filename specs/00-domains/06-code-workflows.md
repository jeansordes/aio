# Code Workflows

Version 3 replaces the YAML runtime with TypeScript workflow files executed by a
self-hosted Inngest server. A local aio daemon supervises Inngest, a persistent local
Redis and one worker that loads the workflows of every discovered project. aio adds what
Inngest lacks: subscription-backed agent harnesses, ordered model profiles with quota
fallback, independent validation, human approvals, a CLI, logs and workflow graphs. Inngest owns step
persistence, retries, waits and the run history; aio shows runs over their graph.
The product requirements live in docs/prd-v3.md. The v2 runtime stays until 1.0.
