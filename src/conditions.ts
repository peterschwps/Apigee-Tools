// Formatting of conditions: a condition that fits stays on one line; a longer
// one breaks before its `and` and `or` operators, opens long parenthesized
// groups, and indents an `and` chain inside an `or` chain, which binds first.
// A single comparison stays whole, also in parentheses or after `not`.
// Independent of VS Code, like the linter.
import type { TextEdit } from './fixes';
import { parseXml, type XmlNode } from './xml';

/** How formatted conditions are indented and how wide they may be. */
export type ConditionLayout = {
  /** One level of indentation, such as four spaces or a tab. */
  indentUnit: string;
  tabSize: number;
  width: number;
};

/** Formats the conditions that a range touches. */
export type ConditionFormat = { count: number; edits: TextEdit[] };

/** A parsed condition, with operators as they are written. */
type Expression =
  | { kind: 'comparison'; text: string }
  | { kind: 'group'; inner: Expression }
  | { kind: 'not'; operator: string; operand: Expression }
  | { kind: 'and' | 'or'; operands: Expression[]; operators: string[] };

type Token = {
  kind: 'atom' | 'and' | 'or' | 'not' | '(' | ')';
  text: string;
  /** Whether whitespace precedes the token. */
  spaced: boolean;
};

// && and || as written in XML: as entities, character references, or bare in
// decoded text
const andOperator = /^(?:&amp;|&#0*38;|&#x0*26;|&){2}/i;
const orOperator = /^(?:\||&#0*124;|&#x0*7c;){2}/i;

/** Thrown for a condition that cannot be parsed. */
class ConditionSyntaxError extends Error {}

/**
 * Returns the edits that format the conditions touched by a range, leaving
 * out conditions that are formatted already or cannot be formatted.
 */
export function conditionFormat(
  xml: string,
  start: number,
  end: number,
  layout: ConditionLayout,
): ConditionFormat {
  // Offsets in a document with XML errors are not reliable
  const { root, syntaxIssues } = parseXml(xml);
  if (!root || syntaxIssues.length) return { count: 0, edits: [] };
  const edits: TextEdit[] = [];
  for (const condition of conditionElements(root)) {
    if (condition.end < start || condition.start > end) continue;
    const edit = formatElement(xml, condition, layout);
    if (edit) edits.push(edit);
  }
  return { count: edits.length, edits };
}

/**
 * Returns a condition on one line for display, such as in the outline. Text
 * that cannot be parsed keeps its words with single spaces between them.
 */
export function conditionOnOneLine(text: string): string {
  try {
    return flat(parse(tokenize(text)));
  } catch {
    return text.trim().replace(/\s+/g, ' ');
  }
}

/** Returns the edit that formats one Condition element, if it changes. */
function formatElement(
  xml: string,
  condition: XmlNode,
  layout: ConditionLayout,
): TextEdit | undefined {
  // The content lies between the end of the start tag and the end tag
  const contentStart =
    xml.indexOf(
      '>',
      condition.attributes.at(-1)?.valueEnd ?? condition.nameEnd,
    ) + 1;
  const contentEnd = xml.lastIndexOf('</', condition.end - 1);
  if (contentStart <= 0 || contentEnd < contentStart) return undefined;
  const content = xml.slice(contentStart, contentEnd);

  // Comments, CDATA, and quotes as entities are left alone
  if (!content.trim() || /<|&quot;|&apos;/.test(content)) return undefined;
  let expression: Expression;
  try {
    expression = parse(tokenize(content));
  } catch {
    return undefined;
  }

  const lineStart = xml.lastIndexOf('\n', condition.start - 1) + 1;
  const lineIndent = /^[ \t]*/.exec(xml.slice(lineStart))![0];
  const column = columns(xml.slice(lineStart, condition.start), layout);
  const tags = '<Condition>'.length + '</Condition>'.length;
  const oneLine = flat(expression);
  let text: string;
  if (column + tags + columns(oneLine, layout) <= layout.width) {
    text = oneLine;
  } else {
    const newline = xml.includes('\r\n') ? '\r\n' : '\n';
    const lines = new Printer(layout).layout(
      expression,
      lineIndent + layout.indentUnit,
      '',
      '',
    );
    text = newline + lines.join(newline) + newline + lineIndent;
  }
  return text === content
    ? undefined
    : { start: contentStart, end: contentEnd, text };
}

/** Lists the Condition elements of a document that hold only text. */
function conditionElements(node: XmlNode): XmlNode[] {
  if (node.name === 'Condition') return node.children.length ? [] : [node];
  return node.children.flatMap(conditionElements);
}

/** Breaks long expressions over lines at a given indentation. */
class Printer {
  constructor(private readonly options: ConditionLayout) {}

  /**
   * Lays out an expression, with text before its first and after its last
   * line, on one line if it fits.
   */
  layout(
    expression: Expression,
    indent: string,
    prefix: string,
    suffix: string,
  ): string[] {
    const line = indent + prefix + flat(expression) + suffix;
    // A single comparison cannot get narrower, even in parentheses
    if (
      columns(line, this.options) <= this.options.width ||
      expression.kind === 'comparison' ||
      single(expression)
    ) {
      return [line];
    }
    switch (expression.kind) {
      case 'not':
        return this.layout(
          expression.operand,
          indent,
          prefix + notPrefix(expression.operator),
          suffix,
        );
      case 'group':
        return [
          indent + prefix + '(',
          ...this.layout(
            expression.inner,
            indent + this.options.indentUnit,
            '',
            '',
          ),
          indent + ')' + suffix,
        ];
      default:
        return this.chain(expression, indent, prefix, suffix);
    }
  }

  /**
   * Puts each operand of a chain on its own line, after its operator. An
   * `and` chain inside an `or` chain always breaks, with its continuation
   * lines indented, so that its precedence shows.
   */
  private chain(
    expression: Extract<Expression, { kind: 'and' | 'or' }>,
    indent: string,
    prefix: string,
    suffix: string,
  ): string[] {
    const last = expression.operands.length - 1;
    return expression.operands.flatMap((operand, index) => {
      const lead = index ? expression.operators[index - 1] + ' ' : prefix;
      const end = index === last ? suffix : '';
      if (expression.kind === 'or' && operand.kind === 'and') {
        return this.chain(operand, indent, lead, end).map((line, at) =>
          at ? this.options.indentUnit + line : line,
        );
      }
      return this.layout(operand, indent, lead, end);
    });
  }
}

/** Returns whether an expression is a comparison, maybe grouped or negated. */
function single(expression: Expression): boolean {
  if (expression.kind === 'group') return single(expression.inner);
  if (expression.kind === 'not') return single(expression.operand);
  return expression.kind === 'comparison';
}

/** Splits a condition into strings, parentheses, operators, and other words. */
function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let spaced = false;
  const push = (kind: Token['kind'], token: string): void => {
    tokens.push({ kind, text: token, spaced });
    index += token.length;
    spaced = false;
  };
  while (index < text.length) {
    const rest = text.slice(index);
    const character = text[index];
    if (/\s/.test(character)) {
      index++;
      spaced = true;
      continue;
    }

    // Strings in double quotes; single quotes enclose variable names. Apigee
    // ends a string at the next quote, even after a backslash.
    if (character === '"' || character === "'") {
      const close = text.indexOf(character, index + 1);
      if (close < 0) throw new ConditionSyntaxError('Unclosed string.');
      push('atom', text.slice(index, close + 1));
      continue;
    }
    if (character === '(' || character === ')') {
      push(character, character);
      continue;
    }
    const and = andOperator.exec(rest)?.[0];
    const or = orOperator.exec(rest)?.[0];
    if (and || or) {
      push(and ? 'and' : 'or', (and ?? or)!);
      continue;
    }
    if (character === '!' && text[index + 1] !== '=') {
      push('not', '!');
      continue;
    }

    // Words, including comparison operators and the word forms of and, or, not
    const word = /^[^\s()"']+/.exec(rest)![0];
    const lower = word.toLowerCase();
    push(
      lower === 'and' || lower === 'or' || lower === 'not' ? lower : 'atom',
      word,
    );
  }
  return tokens;
}

/** Parses tokens with Java precedence: not, then and, then or. */
function parse(tokens: readonly Token[]): Expression {
  let position = 0;
  const next = (): Token | undefined => tokens[position];

  const unary = (): Expression => {
    const token = next();
    if (token?.kind === 'not') {
      position++;
      return { kind: 'not', operator: token.text, operand: unary() };
    }
    if (token?.kind === '(') {
      position++;
      const inner = or();
      if (next()?.kind !== ')') throw new ConditionSyntaxError('Missing ).');
      position++;
      return { kind: 'group', inner };
    }
    // Words of a comparison keep whether they were apart, with one space
    let text = '';
    while (next()?.kind === 'atom') {
      const word = tokens[position++];
      text += (text && word.spaced ? ' ' : '') + word.text;
    }
    if (!text) throw new ConditionSyntaxError('Missing comparison.');
    return { kind: 'comparison', text };
  };
  const chain =
    (kind: 'and' | 'or', operand: () => Expression) => (): Expression => {
      const operands = [operand()];
      const operators: string[] = [];
      while (next()?.kind === kind) {
        operators.push(tokens[position++].text);
        operands.push(operand());
      }
      return operands.length === 1
        ? operands[0]
        : { kind, operands, operators };
    };
  const and = chain('and', unary);
  const or = chain('or', and);

  const expression = or();
  if (position < tokens.length) {
    throw new ConditionSyntaxError(`Unexpected ${tokens[position].text}.`);
  }
  return expression;
}

/** Writes an expression on one line with single spaces. */
function flat(expression: Expression): string {
  switch (expression.kind) {
    case 'comparison':
      return expression.text;
    case 'group':
      return `(${flat(expression.inner)})`;
    case 'not':
      return notPrefix(expression.operator) + flat(expression.operand);
    default:
      return expression.operands
        .map(
          (operand, index) =>
            (index ? expression.operators[index - 1] + ' ' : '') +
            flat(operand),
        )
        .join(' ');
  }
}

/** The symbol `!` precedes its operand directly; the word needs a space. */
function notPrefix(operator: string): string {
  return operator === '!' ? operator : operator + ' ';
}

/** Counts the columns of text, with a tab as wide as the tab size. */
function columns(text: string, layout: ConditionLayout): number {
  let count = 0;
  for (const character of text) {
    count += character === '\t' ? layout.tabSize : 1;
  }
  return count;
}
