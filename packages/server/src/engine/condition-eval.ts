// Deliberately restricted expression language: paths, literals, comparisons, &&, ||, ! and parentheses.
// No eval/Function, property calls, prototype access or executable JavaScript.
export function lookup(context: any, path: string): any {
  let v = context;
  for (const k of path.split(".")) {
    if (["__proto__", "prototype", "constructor"].includes(k))
      throw new Error("Unsafe property");
    v = v != null && Object.hasOwn(Object(v), k) ? v[k] : undefined;
  }
  return v;
}
export function evaluate(expression: string, context: any): boolean {
  const pattern =
    /\s*(===|!==|==|!=|>=|<=|&&|\|\||[()!<>]|-?\d+(?:\.\d+)?|"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z_][\w.-]*)/gy;
  const tokens: string[] = [];
  let index = 0;
  while (index < expression.trimEnd().length) {
    pattern.lastIndex = index;
    const m = pattern.exec(expression);
    if (!m) throw new Error("Invalid condition expression");
    tokens.push(m[1]);
    index = pattern.lastIndex;
  }
  let p = 0;
  const take = () => tokens[p++];
  function atom(): any {
    const t = take();
    if (t === "!") return !atom();
    if (t === "(") {
      const v = or();
      if (take() !== ")") throw new Error("Expected closing parenthesis");
      return v;
    }
    if (t === undefined) throw new Error("Missing expression");
    if (t.startsWith('"')) return JSON.parse(t);
    if (t.startsWith("'")) return t.slice(1, -1);
    if (t === "true") return true;
    if (t === "false") return false;
    if (t === "null") return null;
    if (/^-?\d/.test(t)) return Number(t);
    if (!/^[A-Za-z_][\w.-]*$/.test(t)) throw new Error("Unexpected token");
    return lookup(context, t);
  }
  function compare(): any {
    const a = atom(),
      op = tokens[p];
    if (["==", "===", "!=", "!==", ">", "<", ">=", "<="].includes(op)) {
      p++;
      const b = atom();
      switch (op) {
        case "==":
        case "===":
          return a === b;
        case "!=":
        case "!==":
          return a !== b;
        case ">":
          return a > b;
        case "<":
          return a < b;
        case ">=":
          return a >= b;
        case "<=":
          return a <= b;
      }
    }
    return a;
  }
  function and(): any {
    let v = compare();
    while (tokens[p] === "&&") {
      p++;
      const b = compare();
      v = Boolean(v) && Boolean(b);
    }
    return v;
  }
  function or(): any {
    let v = and();
    while (tokens[p] === "||") {
      p++;
      const b = and();
      v = Boolean(v) || Boolean(b);
    }
    return v;
  }
  const value = or();
  if (p !== tokens.length) throw new Error("Unexpected trailing tokens");
  return Boolean(value);
}
export function template(text: string, context: any): string {
  return text.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, path) => {
    const v = lookup(context, path);
    return v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v);
  });
}
