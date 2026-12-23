// Small argument parser for the run commands.
export type Parsed = { positionals: string[]; flags: Set<string>; values: Map<string, string>; help: boolean };

export function parseArgs(args: string[], usage: string, spec: { flags?: string[]; values?: string[] } = {}): Parsed {
  const parsed: Parsed = { positionals: [], flags: new Set(), values: new Map(), help: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      parsed.positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") parsed.help = true;
    else if (spec.flags?.includes(arg)) parsed.flags.add(arg);
    else if (spec.values?.includes(arg)) {
      const value = args[++i];
      if (value === undefined) throw new Error(`${arg} needs a value.\n${usage}`);
      parsed.values.set(arg, value);
    } else if (arg.length > 1 && arg.startsWith("-")) throw new Error(`Unknown option: ${arg}\n${usage}`);
    else parsed.positionals.push(arg);
  }
  return parsed;
}
