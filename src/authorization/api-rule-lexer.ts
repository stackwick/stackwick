export class ApiRuleError extends Error {
  readonly phase: "lex" | "parse" | "compile";
  readonly offset: number;

  constructor(phase: ApiRuleError["phase"], offset: number, message: string) {
    super(`${message} (offset ${offset})`);
    this.name = "ApiRuleError";
    this.phase = phase;
    this.offset = offset;
  }
}

export const apiRuleLimits = {
  source: 4096,
  tokens: 256,
  nesting: 24,
  bindings: 32,
} as const;

export type RuleToken =
  | { kind: "word" | "string" | "symbol"; value: string; offset: number }
  | { kind: "number"; value: number; offset: number }
  | { kind: "end"; offset: number };

export function lexApiRule(source: string): RuleToken[] {
  if (source.length > apiRuleLimits.source) {
    throw new ApiRuleError("lex", apiRuleLimits.source, "Rule is too long");
  }

  const tokens: RuleToken[] = [];
  const words = /[a-z_][a-z0-9_]*/y;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: JSON forbids raw control characters in strings.
  const strings = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  const numbers = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  const symbols = /&&|\|\||!=|<=|>=|[!=<>().,@:[\]]/y;
  let offset = 0;
  while (offset < source.length) {
    const char = source.charAt(offset);
    if (" \t\r\n".includes(char)) {
      offset++;
      continue;
    }
    if (tokens.length === apiRuleLimits.tokens) {
      throw new ApiRuleError("lex", offset, "Rule has too many tokens");
    }

    const [kind, pattern] =
      char === '"'
        ? (["string", strings] as const)
        : /[a-z_]/.test(char)
          ? (["word", words] as const)
          : /[0-9-]/.test(char)
            ? (["number", numbers] as const)
            : (["symbol", symbols] as const);
    pattern.lastIndex = offset;
    const match = pattern.exec(source);
    if (!match) {
      throw new ApiRuleError("lex", offset, `Invalid ${kind}`);
    }
    const [text] = match;
    if (kind === "number") {
      const value = Number(text);
      if (
        !Number.isFinite(value) ||
        (Number.isInteger(value) && !Number.isSafeInteger(value))
      ) {
        throw new ApiRuleError("lex", offset, "Number is out of range");
      }
      tokens.push({ kind, value: value === 0 ? 0 : value, offset });
    } else {
      const value = kind === "string" ? (JSON.parse(text) as string) : text;
      // SQLite bindings encode text as UTF-8; avoid silently replacing a surrogate.
      if (kind === "string" && /[\uD800-\uDFFF]/u.test(value)) {
        throw new ApiRuleError(
          "lex",
          offset,
          "String contains an unpaired surrogate",
        );
      }
      tokens.push({ kind, value, offset });
    }
    offset = pattern.lastIndex;
  }
  tokens.push({ kind: "end", offset });
  return tokens;
}
