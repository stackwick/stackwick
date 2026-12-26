import { ApiRuleError, apiRuleLimits, lexApiRule } from "./api-rule-lexer.ts";

export type Comparison = "=" | "!=" | "<" | "<=" | ">" | ">=";
export type RequestReference =
  | { part: "method" }
  | { part: "params" | "query"; field: string }
  | { part: "body"; field: string; isset: boolean };

type RuleLiteral = {
  kind: "literal";
  value: string | number | boolean | null;
  offset: number;
};

type RuleNode =
  | RuleLiteral
  | { kind: "reference"; scope: string; field: string }
  | {
      kind: "qualified_reference";
      scope: string;
      qualifier: string;
      field: string;
    }
  | { kind: "request"; reference: RequestReference }
  | { kind: "now" }
  | { kind: "changed"; field: string }
  | { kind: "in"; operand: RuleExpression; values: RuleLiteral[] }
  | { kind: "not"; operand: RuleExpression }
  | { kind: "null_test"; operand: RuleExpression; negated: boolean }
  | { kind: "length"; operand: RuleExpression }
  | { kind: "starts_with"; operand: RuleExpression; prefix: RuleExpression }
  | {
      kind: "binary";
      operator: Comparison | "&&" | "||";
      left: RuleExpression;
      right: RuleExpression;
    }
  | { kind: "exists"; collection: string; predicate: RuleExpression }
  | { kind: "empty"; collection: string };

export type RuleExpression = RuleNode & { offset: number };

export function parseApiRule(source: string): RuleExpression {
  const tokens = lexApiRule(source);
  let index = 0;
  const peek = () => tokens[index];

  function accept(kind: "word" | "symbol", value: string) {
    const token = peek();
    if (token.kind !== kind || token.value !== value) return undefined;
    index++;
    return token;
  }

  function expect(kind: "word" | "symbol", value: string): void {
    if (!accept(kind, value)) {
      throw new ApiRuleError("parse", peek().offset, `Expected '${value}'`);
    }
  }

  function word() {
    const token = peek();
    if (token.kind !== "word") {
      throw new ApiRuleError("parse", token.offset, "Expected a name");
    }
    index++;
    return token.value;
  }

  function literal(): RuleLiteral | undefined {
    const token = peek();
    const next = tokens[index + 1];
    const { offset } = token;
    if (token.kind === "string" || token.kind === "number") {
      index++;
      return { kind: "literal", value: token.value, offset };
    }
    if (
      token.kind === "word" &&
      (token.value === "true" ||
        token.value === "false" ||
        token.value === "null") &&
      !(next?.kind === "symbol" && next.value === ".")
    ) {
      index++;
      return {
        kind: "literal",
        value: token.value === "null" ? null : token.value === "true",
        offset,
      };
    }
  }

  function requestReference(): RequestReference {
    const part = word();
    switch (part) {
      case "method":
        return { part };
      case "params":
        expect("symbol", ".");
        return { part, field: word() };
      case "body": {
        expect("symbol", ".");
        const field = word();
        const isset = !!accept("symbol", ":");
        if (isset) expect("word", "isset");
        return { part, field, isset };
      }
      case "query": {
        expect("symbol", "[");
        const key = peek();
        if (key.kind !== "string")
          throw new ApiRuleError(
            "parse",
            key.offset,
            "Expected a quoted query parameter name",
          );
        index++;
        expect("symbol", "]");
        return { part, field: key.value };
      }
      default:
        throw new ApiRuleError(
          "parse",
          tokens[index - 1].offset,
          `Unknown request field '${part}'`,
        );
    }
  }

  function primary(depth: number): RuleExpression {
    const token = peek();
    const { offset } = token;
    if (accept("symbol", "(")) {
      const expression = disjunction(depth + 1);
      expect("symbol", ")");
      return expression;
    }
    const value = literal();
    if (value) return value;
    if (accept("symbol", "@")) {
      const scope = `@${word()}`;
      if (scope === "@now") return { kind: "now", offset };
      expect("symbol", ".");
      if (scope === "@request")
        return { kind: "request", reference: requestReference(), offset };
      const field = word();
      if (accept("symbol", ".")) {
        return {
          kind: "qualified_reference",
          scope,
          qualifier: field,
          field: word(),
          offset,
        };
      }
      if (scope === "@new" && accept("symbol", ":")) {
        expect("word", "changed");
        return { kind: "changed", field, offset };
      }
      return { kind: "reference", scope, field, offset };
    }
    const name = word();
    // Keywords can still be catalog names when followed by a dot.
    if (accept("symbol", ".")) {
      return { kind: "reference", scope: name, field: word(), offset };
    }
    if (name === "length" || name === "starts_with") {
      expect("symbol", "(");
      const operand = disjunction(depth + 1);
      if (name === "length") {
        expect("symbol", ")");
        return { kind: name, operand, offset };
      }
      expect("symbol", ",");
      const prefix = disjunction(depth + 1);
      expect("symbol", ")");
      return { kind: name, operand, prefix, offset };
    }
    if (name === "exists" || name === "empty") {
      expect("symbol", "(");
      const collection = word();
      if (name === "empty") {
        expect("symbol", ")");
        return { kind: "empty", collection, offset };
      }
      expect("symbol", ",");
      const predicate = disjunction(depth + 1);
      expect("symbol", ")");
      return { kind: "exists", collection, predicate, offset };
    }
    throw new ApiRuleError(
      "parse",
      offset,
      "Expected a literal, reference, or function call",
    );
  }

  function negation(depth: number): RuleExpression {
    if (depth > apiRuleLimits.nesting) {
      throw new ApiRuleError(
        "parse",
        peek().offset,
        "Rule is nested too deeply",
      );
    }
    const not = accept("symbol", "!");
    if (not)
      return { kind: "not", operand: negation(depth + 1), offset: not.offset };
    const left = primary(depth);
    const token = peek();
    if (token.kind === "symbol") {
      switch (token.value) {
        case "=":
        case "!=":
        case "<":
        case "<=":
        case ">":
        case ">=":
          index++;
          return {
            kind: "binary",
            operator: token.value,
            left,
            right: primary(depth),
            offset: token.offset,
          };
      }
    }
    if (accept("word", "is")) {
      const negated = accept("word", "not") !== undefined;
      expect("word", "null");
      return {
        kind: "null_test",
        operand: left,
        negated,
        offset: token.offset,
      };
    }
    if (accept("word", "in")) {
      expect("symbol", "[");
      const values: RuleLiteral[] = [];
      do {
        const value = literal();
        if (!value)
          throw new ApiRuleError(
            "parse",
            peek().offset,
            "Expected a list literal",
          );
        values.push(value);
      } while (accept("symbol", ","));
      expect("symbol", "]");
      return { kind: "in", operand: left, values, offset: token.offset };
    }
    return left;
  }

  function chain(
    operator: "&&" | "||",
    operand: () => RuleExpression,
  ): RuleExpression {
    let left = operand();
    for (
      let token = accept("symbol", operator);
      token;
      token = accept("symbol", operator)
    ) {
      left = {
        kind: "binary",
        operator,
        left,
        right: operand(),
        offset: token.offset,
      };
    }
    return left;
  }

  function disjunction(depth: number): RuleExpression {
    return chain("||", () => chain("&&", () => negation(depth)));
  }

  const expression = disjunction(0);
  if (peek().kind !== "end") {
    throw new ApiRuleError(
      "parse",
      peek().offset,
      "Unexpected token after expression",
    );
  }
  return expression;
}
