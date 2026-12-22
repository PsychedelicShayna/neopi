import { listPromptFilters, parseTemplate } from "@oh-my-pi/pi-utils/template";

interface Position {
	offset: number;
	line: number;
	column: number;
}

export interface PromptReference {
	kind: "helper" | "variable";
	name: string;
	path: string;
	loc: { start: Position; end: Position };
	expression: string;
}

export function globalPromptHelpers(): string[] {
	return Array.from(listPromptFilters()).filter(name => name !== "jtdToTypeScript" && name !== "renderYieldSchema");
}

/** Resolve runtime template references, mapping loop variables back to the iterable's context path. */
export function analyzePromptReferences(text: string): PromptReference[] {
	const nodes = parseTemplate(text);
	type Node = (typeof nodes)[number];
	type Expr = Extract<Node, { t: "output" }>["expr"];
	const references: PromptReference[] = [];
	const starts = [0];
	for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
	function position(offset: number): Position {
		let low = 0;
		let high = starts.length;
		while (low + 1 < high) {
			const mid = (low + high) >>> 1;
			if (starts[mid] <= offset) low = mid;
			else high = mid;
		}
		return { offset, line: low + 1, column: offset - starts[low] + 1 };
	}
	function add(kind: PromptReference["kind"], name: string, path: string, at: number): void {
		const end = at + name.length;
		references.push({
			kind,
			name,
			path,
			loc: { start: position(at), end: position(end) },
			expression: text.slice(at, end),
		});
	}
	function visit(expr: Expr, locals: ReadonlyMap<string, string>, suffix = ""): string {
		switch (expr.t) {
			case "name": {
				const root = locals.get(expr.name) ?? expr.name;
				if (!root) return "";
				add("variable", expr.name + suffix, root + suffix, expr.at);
				return root + suffix;
			}
			case "attr":
				return visit(expr.object, locals, `.${expr.name}${suffix}`);
			case "index":
				visit(expr.index, locals);
				return visit(expr.object, locals, expr.index.t === "literal" ? `.${expr.index.value}${suffix}` : "");
			case "filter": {
				const input = visit(expr.input, locals);
				add("helper", expr.name, expr.name, text.indexOf(expr.name, expr.at));
				for (const arg of expr.args) visit(arg, locals);
				return input;
			}
			case "defined":
			case "not":
			case "negate":
				visit(expr.operand, locals);
				break;
			case "binary":
				visit(expr.left, locals);
				visit(expr.right, locals);
				break;
			case "conditional":
				visit(expr.test, locals);
				visit(expr.consequent, locals);
				if (expr.alternate) visit(expr.alternate, locals);
				break;
			case "list":
				for (const item of expr.items) visit(item, locals);
				break;
			case "dict":
				for (const [key, value] of expr.entries) {
					visit(key, locals);
					visit(value, locals);
				}
		}
		return "";
	}
	function walk(body: Node[], locals: Map<string, string>): void {
		for (const node of body) {
			switch (node.t) {
				case "output":
					visit(node.expr, locals);
					break;
				case "if": {
					const after = new Map(locals);
					walk(node.otherwise, after);
					for (const branch of node.branches) {
						visit(branch.test, locals);
						const scope = new Map(locals);
						walk(branch.body, scope);
						for (const name of after.keys()) if (!scope.has(name)) after.delete(name);
					}
					for (const [name, value] of after) locals.set(name, value);
					break;
				}
				case "for": {
					const path = visit(node.iterable, locals);
					if (node.separator) visit(node.separator, locals);
					const scope = new Map(locals);
					for (const name of node.targets) scope.set(name, node.targets.length === 1 && path ? `${path}[]` : "");
					if (node.filter) visit(node.filter, scope);
					scope.set("loop", "");
					walk(node.body, scope);
					walk(node.otherwise, locals);
					break;
				}
				case "set":
					if (node.expr) visit(node.expr, locals);
					else walk(node.body, locals);
					locals.set(node.name, "");
					break;
				case "block":
					walk(node.body, locals);
					break;
				case "filter":
					add("helper", node.name, node.name, text.indexOf(node.name, node.at));
					for (const arg of node.args) visit(arg, locals);
					walk(node.body, locals);
			}
		}
	}
	walk(nodes, new Map());
	return references;
}
