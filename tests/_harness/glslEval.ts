/**
 * A tiny evaluator for the GLSL subset a lighting helper function uses, so a test can run the shipped GLSL text
 * numerically and compare it with its TS reference (instead of pinning the text, which compares the constant
 * with itself). Supported: one function `<type> name( [const in] <type> arg, ... ) { ... }`; statements
 * `float|vec3 x = e;`, `x = e;` (a local declared above), `if ( e ) return e;`, `if ( e ) { ... }`, `return e;`; expressions with + - * / (scalar
 * broadcast), unary -, comparisons, && ||, ?:, member access (`light.position`), and the builtins max, min,
 * clamp, mix, abs, length, dot, exp, smoothstep, saturate, sin, fract, floor, float, all, equal, vec2, vec3, vec4 (float, bool, vec2, vec3 and vec4 locals), any, lessThan, greaterThan (a bool vector is a 0/1 array), unary `!`, a
 * mat4 times a vec4 (a mat4 is a 16-number column-major array, like the GL uniform), and `v.x = e;` / `v.z -= e;` on a local vector (copy on write). Anything else throws, so an unsupported edit to the
 * GLSL fails the test loudly rather than evaluating wrongly.
 *
 * Optional `ctx`: `names` supplies free names (uniforms), read at each call, so a test may change them between calls;
 * `fns` supplies functions beyond the builtins (another helper, or a sampler stub). A vector swizzle (`r.y`, `c.rgb`)
 * reads components.
 */
export type GVal = number | readonly number[] | { readonly [k: string]: GVal };

type Tok = { t: 'num'; v: number } | { t: 'id'; v: string } | { t: 'op'; v: string };

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  const re = /\s*(?:(\d+\.\d*(?:e[-+]?\d+)?|\.\d+(?:e[-+]?\d+)?|\d+(?:e[-+]?\d+)?)|([A-Za-z_]\w*)|(<=|>=|==|!=|&&|\|\||[-+*/(){}<>?:;,.=!]))/gy;
  let m: RegExpExecArray | null;
  let i = 0;
  src = src.replace(/\/\/.*$/gm, '');
  while (i < src.length) {
    if (/^\s*$/.test(src.slice(i))) break;
    re.lastIndex = i;
    m = re.exec(src);
    if (!m) throw new Error(`glslEval: cannot tokenize at '${src.slice(i, i + 20)}'`);
    if (m[1] !== undefined) out.push({ t: 'num', v: Number(m[1]) });
    else if (m[2] !== undefined) out.push({ t: 'id', v: m[2] });
    else out.push({ t: 'op', v: m[3] });
    i = re.lastIndex;
  }
  return out;
}

const isVec = (v: GVal): v is readonly number[] => Array.isArray(v);
const num = (v: GVal): number => { if (typeof v !== 'number') throw new Error('glslEval: expected a float'); return v; };
function zip(a: GVal, b: GVal, f: (x: number, y: number) => number): GVal {
  if (typeof a === 'number' && typeof b === 'number') return f(a, b);
  const av = isVec(a) ? a : null, bv = isVec(b) ? b : null;
  const n = (av ?? bv)!.length;
  if (av && bv && av.length !== bv.length) throw new Error('glslEval: vector size mismatch');
  return Array.from({ length: n }, (_, i) => f(av ? av[i] : num(a), bv ? bv[i] : num(b)));
}
const map = (a: GVal, f: (x: number) => number): GVal => (typeof a === 'number' ? f(a) : (a as readonly number[]).map(f));
const smooth = (e0: number, e1: number, x: number): number => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };

const BUILTINS: Record<string, (...a: GVal[]) => GVal> = {
  max: (a, b) => zip(a, b, Math.max),
  min: (a, b) => zip(a, b, Math.min),
  clamp: (a, lo, hi) => zip(zip(a, lo, Math.max), hi, Math.min),
  mix: (a, b, t) => zip(a, zip(zip(a, b, (x, y) => y - x), t, (dy, tt) => dy * tt), (x, y) => x + y),
  abs: (a) => map(a, Math.abs),
  exp: (a) => map(a, Math.exp),
  saturate: (a) => map(a, (x) => Math.min(1, Math.max(0, x))),
  length: (a) => Math.hypot(...(a as number[])),
  dot: (a, b) => (a as number[]).reduce((s, x, i) => s + x * (b as number[])[i], 0),
  smoothstep: (e0, e1, x) => map(x, (v) => smooth(num(e0), num(e1), v)),
  vec3: (...a) => {
    if (a.length === 1) return [num(a[0]), num(a[0]), num(a[0])];
    const f = a.flatMap((x) => (typeof x === 'number' ? [x] : [...(x as readonly number[])])); // vec3( float, vec2 ) and vec3( vec2, float ) too
    if (f.length !== 3) throw new Error(`glslEval: vec3 of ${f.length} components`);
    return f;
  },
  vec2: (...a) => (a.length === 1 ? [num(a[0]), num(a[0])] : a.map(num)),
  vec4: (...a) => { const f = a.flatMap((x) => (typeof x === 'number' ? [x] : [...(x as readonly number[])])); return f.length === 1 ? [f[0], f[0], f[0], f[0]] : f; },
  any: (a) => ((a as readonly number[]).some((x) => x !== 0) ? 1 : 0),
  lessThan: (a, b) => zip(a, b, (x, y) => (x < y ? 1 : 0)),
  greaterThan: (a, b) => zip(a, b, (x, y) => (x > y ? 1 : 0)),
  sin: (a) => map(a, Math.sin),
  fract: (a) => map(a, (x) => x - Math.floor(x)),
  floor: (a) => map(a, Math.floor),
  float: (a) => num(a),
  all: (a) => ((a as readonly number[]).every((x) => x !== 0) ? 1 : 0),
  equal: (a, b) => zip(a, b, (x, y) => (x === y ? 1 : 0)),
};

function swizzle(v: readonly number[], f: string): GVal {
  if (!/^[xyzwrgba]{1,4}$/.test(f)) throw new Error(`glslEval: bad swizzle ${f}`);
  const out = [...f].map((c) => { const k = SWIZZLE[c]; if (k >= v.length) throw new Error(`glslEval: swizzle ${f} out of range`); return v[k]; });
  return out.length === 1 ? out[0] : out;
}

class Return { constructor(readonly v: GVal) {} }

/** Compile the single GLSL function in `src`; call the result with its arguments in declaration order. */
export interface GlslEvalContext {
  readonly names?: Readonly<Record<string, GVal>>;
  readonly fns?: Readonly<Record<string, (...a: GVal[]) => GVal>>;
}

const SWIZZLE: Record<string, number> = { x: 0, y: 1, z: 2, w: 3, r: 0, g: 1, b: 2, a: 3 };

export function glslFunction(src: string, ctx: GlslEvalContext = {}): (...args: GVal[]) => GVal {
  const toks = tokenize(src);
  let i = 0;
  const peek = (o = 0): Tok | undefined => toks[i + o];
  const isOp = (v: string, o = 0): boolean => { const t = peek(o); return !!t && t.t === 'op' && t.v === v; };
  const eat = (v?: string): Tok => { const t = toks[i++]; if (!t || (v !== undefined && t.v !== v)) throw new Error(`glslEval: expected '${v}' got '${t?.v}'`); return t; };
  // Header.
  eat(); const name = eat().v; eat('(');
  const params: string[] = [];
  while (!isOp(')')) {
    while (peek()?.t === 'id' && peek(1)?.t === 'id') eat(); // qualifiers and the type
    params.push(eat().v as string);
    if (isOp(',')) eat(',');
  }
  eat(')');
  if (typeof name !== 'string') throw new Error('glslEval: no function name');

  type Env = Map<string, GVal>;
  type Expr = (env: Env) => GVal;
  type Stmt = (env: Env) => void;
  const PREC: Record<string, number> = { '||': 1, '&&': 2, '==': 3, '!=': 3, '<': 4, '>': 4, '<=': 4, '>=': 4, '+': 5, '-': 5, '*': 6, '/': 6 };
  const binop = (op: string, a: GVal, b: GVal): GVal => {
    switch (op) {
      case '+': return zip(a, b, (x, y) => x + y);
      case '-': return zip(a, b, (x, y) => x - y);
      case '*':
        if (isVec(a) && a.length === 16 && isVec(b) && b.length === 4) return [0, 1, 2, 3].map((r) => a[r] * b[0] + a[4 + r] * b[1] + a[8 + r] * b[2] + a[12 + r] * b[3]); // mat4 * vec4, column-major
        return zip(a, b, (x, y) => x * y);
      case '/': return zip(a, b, (x, y) => x / y);
      case '<': return num(a) < num(b) ? 1 : 0;
      case '>': return num(a) > num(b) ? 1 : 0;
      case '<=': return num(a) <= num(b) ? 1 : 0;
      case '>=': return num(a) >= num(b) ? 1 : 0;
      case '==': return num(a) === num(b) ? 1 : 0;
      case '!=': return num(a) !== num(b) ? 1 : 0;
      case '&&': return num(a) && num(b) ? 1 : 0;
      case '||': return num(a) || num(b) ? 1 : 0;
    }
    throw new Error(`glslEval: operator ${op}`);
  };
  function primary(): Expr {
    const t = eat();
    let e: Expr;
    if (t.t === 'num') { const v = t.v; e = () => v; }
    else if (t.t === 'op' && t.v === '(') { const inner = expr(); eat(')'); e = inner; }
    else if (t.t === 'op' && t.v === '-') { const a = unaryOperand(); e = (env) => map(a(env), (x) => -x); }
    else if (t.t === 'op' && t.v === '!') { const a = unaryOperand(); e = (env) => (num(a(env)) ? 0 : 1); }
    else if (t.t === 'id' && isOp('(')) {
      const fn = BUILTINS[t.v] ?? ctx.fns?.[t.v];
      if (!fn) throw new Error(`glslEval: unsupported function ${t.v}`);
      eat('(');
      const args: Expr[] = [];
      while (!isOp(')')) { args.push(expr()); if (isOp(',')) eat(','); }
      eat(')');
      e = (env) => fn(...args.map((a) => a(env)));
    } else if (t.t === 'id') { const n = t.v; e = (env) => { if (env.has(n)) return env.get(n)!; const g = ctx.names; if (g && n in g) return g[n]; throw new Error(`glslEval: unknown name ${n}`); }; }
    else throw new Error(`glslEval: unexpected '${t.v}'`);
    while (isOp('.')) { eat('.'); const f = eat().v as string; const base = e; e = (env) => { const o = base(env); if (isVec(o)) return swizzle(o, f); const r = o as Record<string, GVal>; if (typeof r !== 'object' || !(f in r)) throw new Error(`glslEval: no member ${f}`); return r[f]; }; }
    return e;
  }
  function unaryOperand(): Expr { return primary(); }
  function binary(minPrec: number): Expr {
    let left = primary();
    for (;;) {
      const t = peek();
      if (!t || t.t !== 'op' || !(t.v in PREC) || PREC[t.v] < minPrec) return left;
      eat();
      const right = binary(PREC[t.v] + 1);
      const l = left, op = t.v;
      left = (env) => binop(op, l(env), right(env));
    }
  }
  function expr(): Expr {
    const cond = binary(1);
    if (!isOp('?')) return cond;
    eat('?'); const a = expr(); eat(':'); const b = expr();
    return (env) => (num(cond(env)) ? a(env) : b(env));
  }
  function statement(): Stmt {
    const t = peek()!;
    if (t.t === 'id' && t.v === 'return') { eat(); const e = expr(); eat(';'); return (env) => { throw new Return(e(env)); }; }
    if (t.t === 'id' && t.v === 'if') {
      eat(); eat('('); const c = expr(); eat(')');
      const body = isOp('{') ? block() : statement();
      return (env) => { if (num(c(env))) body(env); };
    }
    if (t.t === 'id' && peek(1)?.t === 'op' && peek(1)!.v === '.' && peek(2)?.t === 'id' && peek(3)?.t === 'op' && (peek(3)!.v === '=' || (peek(3)!.v === '-' && peek(4)?.t === 'op' && peek(4)!.v === '='))) {
      // `v.z = e;` or `v.z -= e;` on a local vector: one component, copy on write (the value may be shared with another name)
      eat(); eat('.'); const f = eat().v as string;
      if (!/^[xyzwrgba]$/.test(f)) throw new Error(`glslEval: assignment to ${f}`);
      const minus = isOp('-'); if (minus) eat('-'); eat('='); const e = expr(); eat(';');
      const n = t.v, k = SWIZZLE[f];
      return (env) => { const cur = env.get(n); if (!isVec(cur ?? 0)) throw new Error(`glslEval: ${n} is not a local vector`); const v = [...(cur as readonly number[])]; v[k] = minus ? v[k] - num(e(env)) : num(e(env)); env.set(n, v); };
    }
    if (t.t === 'id' && peek(1)?.t === 'op' && peek(1)!.v === '=') {
      // `v = e;` on a local that was declared above (a whole-value reassignment)
      eat(); eat('='); const e = expr(); eat(';'); const n = t.v;
      return (env) => { if (!env.has(n)) throw new Error(`glslEval: assignment to unknown local ${n}`); env.set(n, e(env)); };
    }
    if (t.t === 'id' && (t.v === 'float' || t.v === 'bool' || t.v === 'vec3' || t.v === 'vec2' || t.v === 'vec4')) {
      eat(); const n = eat().v as string; eat('='); const e = expr(); eat(';');
      return (env) => { env.set(n, e(env)); };
    }
    throw new Error(`glslEval: unsupported statement at '${t.v}'`);
  }
  function block(): Stmt {
    eat('{');
    const body: Stmt[] = [];
    while (!isOp('}')) body.push(statement());
    eat('}');
    return (env) => { for (const s of body) s(env); };
  }
  const body = block();
  return (...args: GVal[]) => {
    const env: Env = new Map(params.map((p, k) => [p, args[k]]));
    try { body(env); } catch (e) { if (e instanceof Return) return e.v; throw e; }
    throw new Error(`glslEval: ${name} fell off its end`);
  };
}
