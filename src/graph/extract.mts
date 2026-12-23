// Reads the graph of each aio.workflow() of a file from its source, without running it (spec 06.08.00).
// Steps are the calls of the context helpers; ifs, switches, loops, iteration callbacks and functions of
// the same file are followed. What cannot be read faithfully becomes a warning.
import * as nodeModule from "node:module";
import { parse } from "acorn";
import { STEP_HELPERS, type GraphNode, type GraphWarning, type StepHelper, type StepNode, type WorkflowGraph } from "./model.mts";

// acorn's ESTree nodes, read generically.
type AnyNode = { type: string; start: number; end: number; loc?: { start: { line: number } }; [key: string]: any };

/**
 * Names bound to the workflow context, to its helpers, to an Inngest-style `step` object (aio 0.11),
 * and the arguments given to the parameters of an inlined function.
 */
type Scope = { contexts: Set<string>; helpers: Map<string, StepHelper>; steps: Set<string>; values: Map<string, AnyNode> };
const newScope = (): Scope => ({ contexts: new Set(), helpers: new Map(), steps: new Set(), values: new Map() });
/** Methods of the `step` object of aio 0.11 that create a step. */
const STEP_METHODS = new Set(["run", "sleep", "sleepUntil"]);

const HELPERS = new Set<string>(STEP_HELPERS);
const ITERATORS = new Set(["map", "forEach", "flatMap", "filter", "reduce", "reduceRight", "some", "every", "find", "findIndex"]);
const GROUPS = new Set(["all", "allSettled", "race", "any"]);
const SKIPPED_KEYS = new Set(["type", "start", "end", "loc", "range"]);

const isFunction = (node: AnyNode | undefined) =>
  node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression" || node?.type === "FunctionDeclaration";

function children(node: AnyNode): AnyNode[] {
  const found: AnyNode[] = [];
  for (const key of Object.keys(node)) {
    if (SKIPPED_KEYS.has(key)) continue;
    const value = node[key];
    if (Array.isArray(value)) for (const item of value) item && typeof item.type === "string" && found.push(item);
    else if (value && typeof value.type === "string") found.push(value);
  }
  return found;
}

function visit(node: AnyNode, action: (node: AnyNode) => void): void {
  action(node);
  for (const child of children(node)) visit(child, action);
}

/** Named functions of the file, wherever they are declared. */
function collectFunctions(program: AnyNode): Map<string, AnyNode> {
  const functions = new Map<string, AnyNode>();
  visit(program, (node) => {
    if (node.type === "FunctionDeclaration" && node.id) functions.set(node.id.name, node);
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && isFunction(node.init)) functions.set(node.id.name, node.init);
  });
  return functions;
}

/** How a statement always ends, if it does. */
function exit(statement: AnyNode | undefined): "return" | "throw" | undefined {
  if (!statement) return undefined;
  if (statement.type === "ReturnStatement") return "return";
  if (statement.type === "ThrowStatement") return "throw";
  if (statement.type === "BlockStatement") return exit(statement.body.at(-1));
  return undefined;
}

const cloneScope = (scope: Scope): Scope => ({
  contexts: new Set(scope.contexts),
  helpers: new Map(scope.helpers),
  steps: new Set(scope.steps),
  values: new Map(scope.values),
});

/** The steps of nodes, without lines: two arms with the same signature show the same thing. */
function signature(nodes: GraphNode[]): string {
  return nodes
    .map((node) =>
      node.kind === "step"
        ? `${node.helper}:${node.id}`
        : node.kind === "loop"
          ? `loop(${signature(node.body)})`
          : `branch(${node.arms.map((arm) => signature(arm.nodes)).join("|")})`,
    )
    .join(",");
}

class Reader {
  readonly warnings: GraphWarning[] = [];
  private readonly inlining: AnyNode[] = [];
  /** Calls of the functions being inlined: steps they run are placed at the outermost call. */
  private readonly sites: AnyNode[] = [];

  private readonly code: string;
  private readonly functions: Map<string, AnyNode>;

  constructor(code: string, functions: Map<string, AnyNode>) {
    this.code = code;
    this.functions = functions;
  }

  text(node: AnyNode, limit = 60): string {
    const text = this.code.slice(node.start, node.end).replace(/\s+/g, " ").trim();
    return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
  }

  line = (node: AnyNode): number => node.loc?.start.line ?? 0;

  warn(node: AnyNode, message: string): void {
    const line = this.line(node);
    if (!this.warnings.some((w) => w.line === line && w.message === message)) this.warnings.push({ line, message });
  }

  workflow(call: AnyNode): WorkflowGraph {
    const [idArg] = call.arguments;
    let workflow = "?";
    if (idArg?.type === "Literal" && typeof idArg.value === "string") workflow = idArg.value;
    else this.warn(call, "the workflow ID is not a string literal");
    let handler: AnyNode | undefined = call.arguments.at(-1);
    if (handler?.type === "Identifier") handler = this.functions.get(handler.name);
    let nodes: GraphNode[] = [];
    if (isFunction(handler)) {
      const scope = newScope();
      if (handler!.params[0]) this.bind(handler!.params[0], { context: true }, scope);
      nodes = this.body(handler!, scope);
    } else this.warn(call, "the workflow handler is not a function of this file: its steps are not shown");
    return { workflow, file: "", line: this.line(call), nodes, warnings: this.warnings.splice(0) };
  }

  private bind(param: AnyNode, source: { context: true } | { helper: StepHelper }, scope: Scope): void {
    if (param.type === "AssignmentPattern") param = param.left;
    if ("helper" in source) {
      if (param.type === "Identifier") scope.helpers.set(param.name, source.helper);
      return;
    }
    if (param.type === "Identifier") scope.contexts.add(param.name);
    if (param.type !== "ObjectPattern") return;
    for (const property of param.properties) {
      if (property.type === "RestElement") {
        if (property.argument.type === "Identifier") scope.contexts.add(property.argument.name);
        continue;
      }
      const key = property.computed ? undefined : (property.key.name ?? property.key.value);
      const value = property.value.type === "AssignmentPattern" ? property.value.left : property.value;
      if (value.type !== "Identifier") continue;
      if (HELPERS.has(key)) scope.helpers.set(value.name, key as StepHelper);
      else if (key === "step") scope.steps.add(value.name);
    }
  }

  private body(fn: AnyNode, scope: Scope): GraphNode[] {
    return fn.body.type === "BlockStatement" ? this.statements(fn.body.body, scope) : this.expression(fn.body, scope);
  }

  private statements(list: AnyNode[], scope: Scope): GraphNode[] {
    const nodes: GraphNode[] = [];
    for (const [index, statement] of list.entries()) {
      // `if (x) return …;` without else: the rest of the block is the other arm.
      if (statement.type === "IfStatement" && !statement.alternate && exit(statement.consequent) === "return") {
        nodes.push(...this.expression(statement.test, scope));
        const yes = this.statement(statement.consequent, scope);
        const rest = this.statements(list.slice(index + 1), scope);
        if (yes.length || rest.length) nodes.push(...this.branch(statement, statement.test, [yes, rest]));
        return nodes;
      }
      nodes.push(...this.statement(statement, scope));
    }
    return nodes;
  }

  /** Both arms run the same steps (a compatibility switch, say): the branch is left out. */
  private branch(node: AnyNode, test: AnyNode, [yes, no]: GraphNode[][]): GraphNode[] {
    if (yes!.length && signature(yes!) === signature(no!)) return yes!;
    return [{ kind: "branch", label: this.text(test), line: this.line(node), arms: [{ label: "then", nodes: yes! }, { label: "else", nodes: no! }] }];
  }

  private loop(node: AnyNode, label: string, body: GraphNode[], parallel = false): GraphNode {
    return { kind: "loop", label: label.length > 60 ? `${label.slice(0, 59)}…` : label, line: this.line(node), ...(parallel && { parallel }), body };
  }

  private statement(statement: AnyNode | null | undefined, scope: Scope): GraphNode[] {
    if (!statement) return [];
    switch (statement.type) {
      case "BlockStatement":
        return this.statements(statement.body, scope);
      case "ExpressionStatement":
        return this.expression(statement.expression, scope);
      case "ReturnStatement":
      case "ThrowStatement":
        return this.expression(statement.argument, scope);
      case "VariableDeclaration":
        return statement.declarations.flatMap((declaration: AnyNode) => this.declaration(declaration, scope));
      case "IfStatement": {
        const test = this.expression(statement.test, scope);
        const yes = this.statement(statement.consequent, scope);
        const no = this.statement(statement.alternate, scope);
        return yes.length || no.length ? [...test, ...this.branch(statement, statement.test, [yes, no])] : test;
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement":
      case "WhileStatement":
      case "DoWhileStatement": {
        const head = [statement.init, statement.test, statement.update, statement.right].flatMap((part) => this.expression(part, scope));
        const body = this.statement(statement.body, scope);
        if (!body.length) return head;
        const label = this.loopLabel(statement);
        return [...head, this.loop(statement, label, body)];
      }
      case "TryStatement": {
        const nodes = this.statement(statement.block, scope);
        const caught = statement.handler ? this.statement(statement.handler.body, scope) : [];
        if (caught.length) nodes.push({ kind: "branch", label: "on error", line: this.line(statement.handler), arms: [{ label: "catch", nodes: caught }] });
        return [...nodes, ...this.statement(statement.finalizer, scope)];
      }
      case "SwitchStatement": {
        const head = this.expression(statement.discriminant, scope);
        const arms = statement.cases
          .map((c: AnyNode) => ({ label: c.test ? `case ${this.text(c.test, 30)}` : "default", nodes: this.statements(c.consequent, scope) }))
          .filter((arm: { nodes: GraphNode[] }) => arm.nodes.length);
        if (!arms.length) return head;
        return [...head, { kind: "branch", label: `switch (${this.text(statement.discriminant, 40)})`, line: this.line(statement), arms }];
      }
      case "LabeledStatement":
        return this.statement(statement.body, scope);
      default:
        // Function and class declarations run when called; the rest holds no step.
        return [];
    }
  }

  /** `for start < items.length`, `for item of items`, `while running`: the part that says how long it goes. */
  private loopLabel(statement: AnyNode): string {
    const binding = (left: AnyNode) =>
      left.type === "VariableDeclaration" ? this.text(left.declarations[0].id, 20) : this.text(left, 20);
    switch (statement.type) {
      case "ForStatement":
        return statement.test ? `for ${this.text(statement.test, 40)}` : "for ever";
      case "ForOfStatement":
        return `for ${statement.await ? "await " : ""}${binding(statement.left)} of ${this.text(statement.right, 30)}`;
      case "ForInStatement":
        return `for ${binding(statement.left)} in ${this.text(statement.right, 30)}`;
      default:
        return `while ${this.text(statement.test, 40)}`;
    }
  }

  private declaration(declaration: AnyNode, scope: Scope): GraphNode[] {
    const { id, init } = declaration;
    if (init?.type === "Identifier" && scope.contexts.has(init.name)) this.bind(id, { context: true }, scope);
    else if (init?.type === "Identifier" && scope.helpers.has(init.name)) this.bind(id, { helper: scope.helpers.get(init.name)! }, scope);
    else if (init?.type === "MemberExpression") {
      const helper = this.helperOf(init, scope);
      if (helper) this.bind(id, { helper }, scope);
    }
    return this.expression(init, scope);
  }

  private expression(expression: AnyNode | null | undefined, scope: Scope): GraphNode[] {
    if (!expression || isFunction(expression)) return [];
    switch (expression.type) {
      case "CallExpression":
        return this.call(expression, scope);
      case "ConditionalExpression": {
        const test = this.expression(expression.test, scope);
        const yes = this.expression(expression.consequent, scope);
        const no = this.expression(expression.alternate, scope);
        return yes.length || no.length ? [...test, ...this.branch(expression, expression.test, [yes, no])] : test;
      }
      case "LogicalExpression": {
        const left = this.expression(expression.left, scope);
        const right = this.expression(expression.right, scope);
        if (!right.length) return left;
        const label = expression.operator === "&&" ? this.text(expression.left) : `${this.text(expression.left, 50)} ${expression.operator} …`;
        const arm = { label: expression.operator === "&&" ? "then" : "else", nodes: right };
        return [...left, { kind: "branch", label, line: this.line(expression), arms: [arm] }];
      }
      default:
        return children(expression).flatMap((child) => this.expression(child, scope));
    }
  }

  private helperOf(callee: AnyNode, scope: Scope): StepHelper | undefined {
    if (callee.type === "Identifier") return scope.helpers.get(callee.name);
    if (callee.type !== "MemberExpression" || callee.computed) return undefined;
    const name: string = callee.property.name;
    const object: AnyNode = callee.object;
    if (object.type === "Identifier" && scope.contexts.has(object.name)) return HELPERS.has(name) ? (name as StepHelper) : undefined;
    // step.run(...) or context.step.run(...), as in aio 0.11.
    const isStep =
      (object.type === "Identifier" && scope.steps.has(object.name)) ||
      (object.type === "MemberExpression" && !object.computed && object.property.name === "step" &&
        object.object.type === "Identifier" && scope.contexts.has(object.object.name));
    return isStep && STEP_METHODS.has(name) ? (name as StepHelper) : undefined;
  }

  private call(call: AnyNode, scope: Scope): GraphNode[] {
    const callee: AnyNode = call.callee;
    const args: AnyNode[] = call.arguments;
    const helper = this.helperOf(callee, scope);
    if (helper) return [...args.slice(1).flatMap((arg) => this.expression(arg, scope)), this.step(helper, call, scope)];

    const member = callee.type === "MemberExpression" && !callee.computed ? (callee.property.name as string) : undefined;
    // items.map(async (item) => …): one iteration per item.
    if (member && ITERATORS.has(member) && isFunction(args[0])) {
      const head = this.expression(callee.object, scope);
      const body = this.callback(args[0]!, scope);
      return body.length ? [...head, this.loop(call, `${this.text(callee.object, 40)}.${member}(…)`, body)] : head;
    }
    // Promise.all(items.map(…)) or Promise.all([a, b]): iterations run together.
    if (member && GROUPS.has(member) && callee.object.type === "Identifier" && callee.object.name === "Promise") {
      const [first] = args;
      if (first?.type === "ArrayExpression") {
        const items = first.elements.map((element: AnyNode) => this.expression(element, scope)).filter((nodes: GraphNode[]) => nodes.length);
        return items.length > 1 ? [this.loop(call, `Promise.${member}([…])`, items.flat(), true)] : items.flat();
      }
      const inner = args.flatMap((arg) => this.expression(arg, scope));
      return inner.length === 1 && inner[0]!.kind === "loop" ? [{ ...inner[0]!, parallel: true }] : inner;
    }
    // A function of this file: its steps take the place of the call.
    if (callee.type === "Identifier" && this.functions.has(callee.name)) {
      const before = args.flatMap((arg) => (isFunction(arg) ? [] : this.expression(arg, scope)));
      return [...before, ...this.inline(this.functions.get(callee.name)!, call, scope)];
    }
    const nodes = this.expression(callee, scope);
    // Callbacks given to other functions may run steps: show them where they are passed.
    for (const arg of args) nodes.push(...(isFunction(arg) ? this.callback(arg, scope) : this.expression(arg, scope)));
    const passesContext = args.some((arg) => arg.type === "Identifier" && (scope.contexts.has(arg.name) || scope.helpers.has(arg.name)));
    if (passesContext && !nodes.length) {
      this.warn(call, `${this.text(callee, 40)}() receives the workflow context: the steps it runs are not shown (define it in this file)`);
    }
    return nodes;
  }

  private callback(fn: AnyNode, scope: Scope): GraphNode[] {
    return this.body(fn, cloneScope(scope));
  }

  private inline(fn: AnyNode, call: AnyNode, scope: Scope): GraphNode[] {
    if (this.inlining.includes(fn)) {
      this.warn(call, `${this.text(call.callee, 40)}() calls itself: its steps are shown once`);
      return [];
    }
    const inner = cloneScope(scope);
    fn.params.forEach((param: AnyNode, index: number) => {
      const arg = this.resolve(call.arguments[index], scope);
      if (param.type === "AssignmentPattern") param = param.left;
      if (arg?.type === "Identifier" && scope.contexts.has(arg.name)) this.bind(param, { context: true }, inner);
      else if (arg?.type === "Identifier" && scope.helpers.has(arg.name)) this.bind(param, { helper: scope.helpers.get(arg.name)! }, inner);
      else if (arg?.type === "Identifier" && scope.steps.has(arg.name) && param.type === "Identifier") inner.steps.add(param.name);
      // A step ID given to a wrapper: run("load", …) calling context.run(id, …).
      else if (arg && param.type === "Identifier") inner.values.set(param.name, arg);
      else if (param.type === "Identifier") inner.values.delete(param.name);
    });
    this.inlining.push(fn);
    this.sites.push(call);
    try {
      return this.body(fn, inner);
    } finally {
      this.inlining.pop();
      this.sites.pop();
    }
  }

  /** The argument a parameter of an inlined function received, if `node` names one. */
  private resolve(node: AnyNode | undefined, scope: Scope): AnyNode | undefined {
    return node?.type === "Identifier" && scope.values.has(node.name) ? scope.values.get(node.name) : node;
  }

  private literal(node: AnyNode | undefined): string | undefined {
    return node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined;
  }

  private step(helper: StepHelper, call: AnyNode, scope: Scope): StepNode {
    const [idArg, second, third] = (call.arguments as (AnyNode | undefined)[]).map((arg) => this.resolve(arg, scope));
    let id = this.literal(idArg);
    if (id === undefined && idArg?.type === "TemplateLiteral") {
      id = idArg.quasis.map((quasi: AnyNode) => quasi.value.cooked ?? quasi.value.raw).join("*");
    }
    if (id === undefined || !id.replace(/\*/g, "")) {
      this.warn(call, `the step ID of ${helper}() is not visible in the source: use a string or a template with fixed text`);
      id = "?";
    }
    const node: StepNode = { kind: "step", helper, id, line: this.line(this.sites[0] ?? call) };
    const detail = this.detail(helper, second, third);
    if (detail) node.detail = detail;
    return node;
  }

  private detail(helper: StepHelper, second: AnyNode | undefined, third: AnyNode | undefined): string | undefined {
    const short = (text: string) => (text.length > 40 ? `${text.slice(0, 39)}…` : text);
    switch (helper) {
      case "agent": {
        if (!second || (second.type === "Identifier" && second.name === "undefined")) return "mid";
        return this.literal(second) ?? this.text(second, 20);
      }
      case "validate": {
        const profile = second?.type === "ObjectExpression"
          ? second.properties.find((p: AnyNode) => p.type === "Property" && !p.computed && (p.key.name ?? p.key.value) === "profile")
          : undefined;
        return profile ? (this.literal(profile.value) ?? this.text(profile.value, 20)) : "low";
      }
      case "script": {
        if (!second) return undefined;
        const command = this.literal(second) ?? this.text(second, 20);
        const args = third?.type === "ArrayExpression"
          ? third.elements.map((e: AnyNode | null) => (e ? (this.literal(e) ?? `\${${this.text(e, 15)}}`) : "")).join(" ")
          : third ? this.text(third, 20) : "";
        return short(`${command} ${args}`.trim());
      }
      case "sleep":
      case "sleepUntil":
        return second ? (this.literal(second) ?? this.text(second, 20)) : undefined;
      default:
        return undefined;
    }
  }
}

/** Node warns that stripTypeScriptTypes is experimental: not news for aio users. */
function quietly<T>(action: () => T): T {
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (!String((warning as Error)?.message ?? warning).includes("stripTypeScriptTypes")) (emit as Function).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    return action();
  } finally {
    process.emitWarning = emit;
  }
}

/** One graph per aio.workflow() call of the source. Throws when the source does not parse. */
export function extractGraphs(source: string, file: string): WorkflowGraph[] {
  const strip = (nodeModule as { stripTypeScriptTypes?: (code: string, options: { mode: "strip" }) => string }).stripTypeScriptTypes;
  if (typeof strip !== "function") throw new Error("Reading workflow graphs needs Node.js 22.13 or later.");
  // Types become blanks: positions and lines stay those of the source.
  const code = /\.m?ts$/.test(file) ? quietly(() => strip(source, { mode: "strip" })) : source;
  const program = parse(code, { ecmaVersion: "latest", sourceType: "module", locations: true, allowHashBang: true }) as unknown as AnyNode;
  const reader = new Reader(code, collectFunctions(program));
  const graphs: WorkflowGraph[] = [];
  visit(program, (node) => {
    const callee = node.callee;
    if (
      node.type === "CallExpression" &&
      callee.type === "MemberExpression" &&
      !callee.computed &&
      callee.property.name === "workflow" &&
      node.arguments.length >= 2
    ) {
      graphs.push({ ...reader.workflow(node), file });
    }
  });
  return graphs;
}
