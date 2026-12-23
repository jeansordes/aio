// Composition root (spec 07.01.00): the only place that chooses the engine adapter.
import { inngestEngine } from "./adapters/inngest/index.mts";
import type { EngineAdapter } from "./core/engine.mts";

export const engine: EngineAdapter = inngestEngine;
