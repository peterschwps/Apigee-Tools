import type { AST, Rule, Scope, SourceCode } from 'eslint';
import type * as ESTree from 'estree';
import readOnlyData from '../data/javascript/read-only-variables.json';
import rhinoData from '../data/javascript/rhino.json';

/** The languageVersion values of the JavaScript policy, oldest first. */
export const languageVersions = [
  'VERSION_DEFAULT',
  'VERSION_1_0',
  'VERSION_1_1',
  'VERSION_1_2',
  'VERSION_1_3',
  'VERSION_1_4',
  'VERSION_1_5',
  'VERSION_1_6',
  'VERSION_1_7',
  'VERSION_1_8',
  'VERSION_ES6',
] as const;
export type LanguageVersion = (typeof languageVersions)[number];

/** How a feature test ended; see data/javascript/rhino.json. */
type Status = 'ok' | 'wrong' | 'syntax' | 'error' | 'crash';

/** A language version that a script runs with, and the policy that sets it. */
export type ScriptVersion = { version: LanguageVersion; policy?: string };

/** What the rules know about the script, passed as `settings.apigee`. */
export type RuleSettings = {
  /** Versions of the policies that run the script; empty means the default. */
  versions: readonly ScriptVersion[];
  /** Globals that the script creates by assigning undeclared names. */
  implicitGlobals?: readonly string[];
};

/** Page that documents the rules; each rule has an anchor there. */
export const rulesDocumentation =
  'https://peterschwps.com/docs/apigee/javascript/';

const tests = rhinoData.tests as Record<
  string,
  Partial<Record<LanguageVersion, Status>>
>;
const rhinoNumbers = rhinoData.versions as Record<LanguageVersion, number>;
const defaultVersions: readonly ScriptVersion[] = [
  { version: 'VERSION_DEFAULT' },
];

/** Returns how a feature test ended in a language version. */
function status(test: string, version: LanguageVersion): Status {
  const result = tests[test]?.[version];
  if (!result) throw new Error(`No Rhino result for "${test}" in ${version}.`);
  return result;
}

/** Returns the script's versions in which a feature test does not pass. */
export function failingVersions(
  test: string,
  versions: readonly ScriptVersion[],
): ScriptVersion[] {
  const effective = versions.length ? versions : defaultVersions;
  return effective.filter(entry => status(test, entry.version) !== 'ok');
}

/**
 * Returns the lowest language version above all given ones in which a feature
 * test passes, or nothing when no higher version supports it.
 */
export function requiredVersion(
  test: string,
  current: readonly LanguageVersion[],
): LanguageVersion | undefined {
  const highest = Math.max(...current.map(version => rhinoNumbers[version]));
  return languageVersions.find(
    version =>
      rhinoNumbers[version] > highest && status(test, version) === 'ok',
  );
}

/** Names the policies behind failing versions, for messages. */
function describeVersions(failing: readonly ScriptVersion[]): string {
  const named = failing.filter(entry => entry.policy);
  if (!named.length) {
    return 'no policy runs this script, so VERSION_DEFAULT applies';
  }
  const byVersion = new Map<LanguageVersion, string[]>();
  for (const { version, policy } of named) {
    byVersion.set(version, [...(byVersion.get(version) ?? []), policy!]);
  }
  return [...byVersion]
    .map(([version, policies]) =>
      policies.length === 1
        ? `${policies[0]} uses ${version}`
        : policies.length === 2
          ? `${policies[0]} and ${policies[1]} use ${version}`
          : `${policies.length} policies use ${version}`,
    )
    .join(' and ');
}

/**
 * Explains why a feature fails in the script's versions, or returns nothing
 * when it works in all of them.
 */
function unsupported(
  test: string,
  label: string,
  settings: RuleSettings,
): string | undefined {
  const failing = failingVersions(test, settings.versions);
  if (!failing.length) return undefined;
  const required = requiredVersion(
    test,
    failing.map(entry => entry.version),
  );
  if (required) {
    return `Rhino supports ${label} only from languageVersion ${required}; ${describeVersions(failing)}.`;
  }
  const statuses = new Set(failing.map(entry => status(test, entry.version)));
  if (statuses.has('syntax')) {
    return `Rhino 1.7.13 cannot compile ${label}, so the deployment fails.`;
  }
  if (statuses.has('crash')) {
    return `Apigee fails the policy at runtime when it runs ${label}.`;
  }
  if (statuses.has('error')) {
    return `Rhino 1.7.13 throws an error at runtime on ${label}.`;
  }
  return `Rhino 1.7.13 runs ${label} with wrong results.`;
}

function settingsOf(context: Rule.RuleContext): RuleSettings {
  const settings = context.settings.apigee as RuleSettings | undefined;
  return settings ?? { versions: defaultVersions };
}

/** Builds rule metadata with a link to the rule's documentation. */
function meta(
  name: string,
  type: 'problem' | 'suggestion',
  description: string,
  messages: Record<string, string>,
): Rule.RuleMetaData {
  return {
    type,
    docs: { description, url: `${rulesDocumentation}#${name}` },
    hasSuggestions: true,
    messages,
    schema: [],
  };
}

/**
 * Returns whether an identifier refers to a global that the script does not
 * declare itself, such as `context` or `Map`.
 */
function isGlobal(sourceCode: SourceCode, node: ESTree.Identifier): boolean {
  for (
    let scope: Scope.Scope | null = sourceCode.getScope(node as Rule.Node);
    scope;
    scope = scope.upper
  ) {
    const variable = scope.set.get(node.name);
    if (variable) return variable.defs.length === 0;
  }
  return true;
}

/** A node with the parent that ESLint adds while it lints. */
type Linked = ESTree.Node & { parent?: Linked | null };

/** Whether a node contains a typeof test for which the check function holds. */
function hasTypeofTest(
  node: unknown,
  check: (argument: ESTree.Node) => boolean,
): boolean {
  if (!node || typeof node !== 'object') return false;
  const candidate = node as ESTree.Node;
  if (
    candidate.type === 'UnaryExpression' &&
    candidate.operator === 'typeof' &&
    check(candidate.argument)
  ) {
    return true;
  }
  return Object.entries(node).some(
    ([key, value]) =>
      key !== 'parent' &&
      (Array.isArray(value)
        ? value.some(item => hasTypeofTest(item, check))
        : value && typeof value === 'object' && hasTypeofTest(value, check)),
  );
}

/**
 * Whether code only runs once a test found a feature, as `module.exports` in
 * `typeof module !== 'undefined' && module.exports`, or is that test. `matches`
 * tells whether a test expression refers to the feature.
 */
function isGuarded(
  node: Linked,
  matches: (test: ESTree.Node) => boolean,
): boolean {
  let child: Linked = node;
  for (
    let parent = node.parent;
    parent;
    child = parent, parent = parent.parent
  ) {
    if (
      (parent.type === 'IfStatement' ||
        parent.type === 'ConditionalExpression') &&
      child !== parent.test &&
      matches(parent.test)
    ) {
      return true;
    }
    if (
      parent.type === 'LogicalExpression' &&
      child === parent.right &&
      matches(parent.left)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * The globals whose existence a test asserts or denies with typeof, as in
 * `typeof module !== 'undefined' && module.exports`.
 */
function typeofAssertions(test: ESTree.Node): {
  exists: string[];
  absent: string[];
} {
  const exists: string[] = [];
  const absent: string[] = [];
  const visit = (node: ESTree.Node) => {
    if (node.type === 'LogicalExpression' && node.operator === '&&') {
      visit(node.left);
      visit(node.right);
      return;
    }
    if (
      node.type !== 'BinaryExpression' ||
      !['===', '!==', '==', '!='].includes(node.operator)
    ) {
      return;
    }
    const [unary, literal] =
      node.left.type === 'UnaryExpression'
        ? [node.left, node.right]
        : [node.right, node.left];
    if (
      unary.type !== 'UnaryExpression' ||
      unary.operator !== 'typeof' ||
      unary.argument.type !== 'Identifier' ||
      literal.type !== 'Literal' ||
      typeof literal.value !== 'string'
    ) {
      return;
    }
    const negated = node.operator.startsWith('!');
    if (literal.value === 'undefined') {
      (negated ? exists : absent).push(unary.argument.name);
    } else if (!negated) {
      exists.push(unary.argument.name);
    }
  };
  visit(test);
  return { exists, absent };
}

/**
 * Whether a reference to a global is `typeof name`, only runs after a
 * `typeof name` test, or sits in a branch that only runs where a global that
 * Apigee lacks exists, as `require()` in `if (typeof module !== 'undefined')`.
 */
export function isTypeofGuarded(
  identifier: ESTree.Identifier,
  isMissing: (name: string) => boolean = () => false,
): boolean {
  const node = identifier as Linked;
  const parent = node.parent;
  if (
    parent?.type === 'UnaryExpression' &&
    parent.operator === 'typeof' &&
    parent.argument === identifier
  ) {
    return true;
  }
  const testsName = (test: ESTree.Node) =>
    hasTypeofTest(
      test,
      argument =>
        argument.type === 'Identifier' && argument.name === identifier.name,
    );
  if (isGuarded(node, testsName)) return true;
  // Branches that need a global Apigee lacks never run in Apigee
  let child: Linked = node;
  for (let up = node.parent; up; child = up, up = up.parent) {
    let test: ESTree.Node | undefined;
    let runsWhenPresent = false;
    if (up.type === 'IfStatement' || up.type === 'ConditionalExpression') {
      test = up.test;
      runsWhenPresent = child === up.consequent;
    } else if (up.type === 'LogicalExpression' && child === up.right) {
      test = up.left;
      runsWhenPresent = up.operator === '&&';
    }
    if (!test || child === test) continue;
    const { exists, absent } = typeofAssertions(test);
    if ((runsWhenPresent ? exists : absent).some(isMissing)) return true;
  }
  return false;
}

/**
 * Whether a static member such as `Object.entries` is tested, assigned as a
 * polyfill, or only used after a test of it, as in `if (!Object.entries)`.
 */
function isFeatureTested(
  sourceCode: SourceCode,
  node: ESTree.MemberExpression,
): boolean {
  const linked = node as Linked;
  const parent = linked.parent;
  if (
    (parent?.type === 'AssignmentExpression' && parent.left === node) ||
    parent?.type === 'UnaryExpression' ||
    (parent?.type === 'LogicalExpression' && parent.left === node) ||
    ((parent?.type === 'IfStatement' ||
      parent?.type === 'ConditionalExpression') &&
      parent.test === node)
  ) {
    return true;
  }
  const text = sourceCode.getText(node);
  const mentions = (test: unknown): boolean => {
    if (!test || typeof test !== 'object') return false;
    const candidate = test as ESTree.Node;
    if (
      candidate.type === 'MemberExpression' &&
      sourceCode.getText(candidate) === text
    ) {
      return true;
    }
    return Object.entries(test).some(
      ([key, value]) =>
        key !== 'parent' &&
        (Array.isArray(value) ? value.some(mentions) : mentions(value)),
    );
  };
  return isGuarded(linked, mentions);
}

/** Returns the name of a non-computed or string-literal property. */
function propertyName(node: ESTree.MemberExpression): string | undefined {
  if (!node.computed && node.property.type === 'Identifier') {
    return node.property.name;
  }
  if (node.property.type === 'Literal') {
    return typeof node.property.value === 'string'
      ? node.property.value
      : undefined;
  }
  return undefined;
}

/** Returns the location from a node's start to just before its body. */
function headLoc(
  sourceCode: SourceCode,
  node: ESTree.Node & { body: ESTree.Node },
): ESTree.SourceLocation {
  const before = sourceCode.getTokenBefore(node.body as Rule.Node);
  return {
    start: node.loc!.start,
    end: before ? before.loc.end : node.loc!.end,
  };
}

/** Replaces a declaration's `let` or `const` keyword. */
function changeKind(
  sourceCode: SourceCode,
  declaration: ESTree.VariableDeclaration,
  kind: 'var' | 'let',
): Rule.SuggestionReportDescriptor {
  return {
    desc: `Change ${declaration.kind} to ${kind}`,
    fix: fixer =>
      fixer.replaceText(
        sourceCode.getFirstToken(declaration as Rule.Node)!,
        kind,
      ),
  };
}

// ---------------------------------------------------------------------------
// apigee/rhino-syntax

/** Syntax that Rhino 1.7.13 handles only in some or no language versions. */
const syntaxFeatures = {
  let: { test: 'let', label: 'let declarations' },
  constLoopHead: {
    test: 'const in for...in head',
    label: 'const in the head of a for…in or for…of loop',
  },
  defaultParameter: { test: 'default parameters', label: 'default parameters' },
  restParameter: { test: 'rest parameters', label: 'rest parameters' },
  trailingParameterComma: {
    test: 'trailing comma in parameters',
    label: 'a comma after the last parameter',
  },
  spreadArgument: { test: 'spread in call', label: 'spread arguments' },
  arraySpread: {
    test: 'spread in array literal',
    label: 'spread elements in array literals',
  },
  objectSpread: { test: 'object spread', label: 'object spread' },
  generator: { test: 'generator function', label: 'generator functions' },
  asyncFunction: { test: 'async function', label: 'async functions' },
  forAwait: { test: 'async function', label: 'for await…of loops' },
  class: { test: 'class declaration', label: 'classes' },
  newTarget: { test: 'new.target', label: 'new.target' },
  dynamicImport: { test: 'dynamic import', label: 'import()' },
  shorthandProperty: {
    test: 'shorthand property',
    label: 'shorthand properties such as { a }',
  },
  computedProperty: {
    test: 'computed property name',
    label: 'computed property names',
  },
  objectDestructuring: {
    test: 'object destructuring',
    label: 'object destructuring without renaming, such as { a } = o',
  },
  destructuringDefault: {
    test: 'destructuring defaults',
    label: 'default values in destructuring',
  },
  objectRest: {
    test: 'object rest in destructuring',
    label: 'rest elements in object destructuring',
  },
  arrayRest: {
    test: 'array rest in destructuring',
    label: 'rest elements in array destructuring',
  },
  forOf: { test: 'for...of over array', label: 'for…of loops' },
  exponent: { test: 'exponent operator', label: 'the ** operator' },
  optionalChaining: { test: 'optional chaining', label: 'optional chaining' },
  nullishCoalescing: { test: 'nullish coalescing', label: 'the ?? operator' },
  logicalAssignment: {
    test: 'logical assignment',
    label: 'logical assignment operators',
  },
  optionalCatchBinding: {
    test: 'optional catch binding',
    label: 'catch clauses without a parameter',
  },
  taggedTemplate: { test: 'tagged template', label: 'tagged templates' },
  binaryLiteral: {
    test: 'binary literal',
    label: 'binary literals such as 0b1',
  },
  octalLiteral: {
    test: 'octal literal 0o',
    label: 'octal literals such as 0o7',
  },
  numericSeparator: { test: 'numeric separator', label: 'numeric separators' },
  bigint: { test: 'BigInt literal', label: 'BigInt literals' },
  regexStickyFlag: {
    test: 'regex sticky flag',
    label: 'the regular expression flag y',
  },
  regexUnicodeFlag: {
    test: 'regex unicode flag',
    label: 'the regular expression flag u',
  },
  regexUnicodeSetsFlag: {
    test: 'regex unicode flag',
    label: 'the regular expression flag v',
  },
  regexDotAllFlag: {
    test: 'regex dotAll flag',
    label: 'the regular expression flag s',
  },
  regexIndicesFlag: {
    test: 'regex indices flag',
    label: 'the regular expression flag d',
  },
  regexNamedGroup: {
    test: 'regex named groups',
    label: 'named capture groups',
  },
  regexLookbehind: { test: 'regex lookbehind', label: 'lookbehind assertions' },
} as const;
export type SyntaxFeature = keyof typeof syntaxFeatures;

/** Returns the feature test behind a rhino-syntax message ID. */
export function syntaxFeatureTest(messageId: string): string | undefined {
  return (syntaxFeatures as Record<string, { test: string }>)[messageId]?.test;
}

const regexFlagFeatures: Record<string, SyntaxFeature> = {
  y: 'regexStickyFlag',
  u: 'regexUnicodeFlag',
  v: 'regexUnicodeSetsFlag',
  s: 'regexDotAllFlag',
  d: 'regexIndicesFlag',
};

/** Finds named groups and lookbehind outside escapes and character classes. */
function regexFeatures(pattern: string): SyntaxFeature[] {
  const found = new Set<SyntaxFeature>();
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '\\') {
      i++;
    } else if (inClass) {
      if (char === ']') inClass = false;
    } else if (char === '[') {
      inClass = true;
    } else if (pattern.startsWith('(?<=', i) || pattern.startsWith('(?<!', i)) {
      found.add('regexLookbehind');
    } else if (pattern.startsWith('(?<', i)) {
      found.add('regexNamedGroup');
    }
  }
  return [...found];
}

const rhinoSyntax: Rule.RuleModule = {
  meta: meta(
    'rhino-syntax',
    'problem',
    'Syntax that Rhino 1.7.13 cannot compile in the languageVersion of the policies that run the script',
    Object.fromEntries(
      Object.keys(syntaxFeatures).map(key => [key, '{{message}}']),
    ),
  ),
  create(context) {
    const { sourceCode } = context;
    const settings = settingsOf(context);
    const report = (
      target: ESTree.Node | AST.Token | ESTree.SourceLocation,
      feature: SyntaxFeature,
      suggest: Rule.SuggestionReportDescriptor[] = [],
    ) => {
      const { test, label } = syntaxFeatures[feature];
      const message = unsupported(test, label, settings);
      if (!message) return;
      const loc =
        'loc' in target && target.loc
          ? target.loc
          : (target as ESTree.SourceLocation);
      context.report({ loc, messageId: feature, data: { message }, suggest });
    };
    const checkFunction = (node: ESTree.Function) => {
      for (const param of node.params) {
        if (param.type === 'AssignmentPattern') {
          report(param, 'defaultParameter');
        } else if (param.type === 'RestElement') {
          report(param, 'restParameter');
        }
      }
      const last = node.params.at(-1);
      const after = last && sourceCode.getTokenAfter(last as Rule.Node);
      if (after?.value === ',') report(after, 'trailingParameterComma');
      if (node.generator) report(headLoc(sourceCode, node), 'generator');
      if (node.async) report(headLoc(sourceCode, node), 'asyncFunction');
    };
    return {
      'VariableDeclaration[kind="let"]'(node: ESTree.VariableDeclaration) {
        report(sourceCode.getFirstToken(node as Rule.Node)!, 'let', [
          changeKind(sourceCode, node, 'var'),
        ]);
      },
      'ForInStatement > VariableDeclaration.left[kind="const"], ForOfStatement > VariableDeclaration.left[kind="const"]'(
        node: ESTree.VariableDeclaration,
      ) {
        report(sourceCode.getFirstToken(node as Rule.Node)!, 'constLoopHead', [
          changeKind(sourceCode, node, 'var'),
        ]);
      },
      FunctionDeclaration: checkFunction,
      FunctionExpression: checkFunction,
      ArrowFunctionExpression: checkFunction,
      SpreadElement(node: ESTree.SpreadElement & Rule.NodeParentExtension) {
        const { type } = node.parent;
        report(
          node,
          type === 'ArrayExpression'
            ? 'arraySpread'
            : type === 'ObjectExpression'
              ? 'objectSpread'
              : 'spreadArgument',
        );
      },
      'ClassDeclaration, ClassExpression'(node: ESTree.Class) {
        report(sourceCode.getFirstToken(node as Rule.Node)!, 'class');
      },
      MetaProperty(node: ESTree.MetaProperty) {
        if (node.meta.name === 'new') report(node, 'newTarget');
      },
      ImportExpression(node: ESTree.ImportExpression) {
        report(node, 'dynamicImport');
      },
      Property(node: ESTree.Property & Rule.NodeParentExtension) {
        if (node.computed) report(node.key, 'computedProperty');
        if (node.parent.type !== 'ObjectExpression' || !node.shorthand) return;
        const name = sourceCode.getText(node.key as Rule.Node);
        report(node, 'shorthandProperty', [
          {
            desc: `Change to ${name}: ${name}`,
            fix: fixer => fixer.replaceText(node, `${name}: ${name}`),
          },
        ]);
      },
      ObjectPattern(node: ESTree.ObjectPattern) {
        const shorthand = node.properties.filter(
          (property): property is ESTree.AssignmentProperty =>
            property.type === 'Property' &&
            property.shorthand &&
            property.value.type !== 'AssignmentPattern',
        );
        if (!shorthand.length) return;
        report(node, 'objectDestructuring', [
          {
            desc: 'Rename each property explicitly, such as { a: a }',
            fix: fixer =>
              shorthand.map(property => {
                const name = sourceCode.getText(property.key as Rule.Node);
                return fixer.replaceText(property, `${name}: ${name}`);
              }),
          },
        ]);
      },
      AssignmentPattern(
        node: ESTree.AssignmentPattern & Rule.NodeParentExtension,
      ) {
        const { type } = node.parent;
        if (type === 'Property' || type === 'ArrayPattern') {
          report(node, 'destructuringDefault');
        }
      },
      RestElement(node: ESTree.RestElement & Rule.NodeParentExtension) {
        if (node.parent.type === 'ObjectPattern') report(node, 'objectRest');
        else if (node.parent.type === 'ArrayPattern') report(node, 'arrayRest');
      },
      ForOfStatement(node: ESTree.ForOfStatement) {
        report(headLoc(sourceCode, node), node.await ? 'forAwait' : 'forOf');
      },
      'BinaryExpression[operator="**"]'(node: ESTree.BinaryExpression) {
        const left = sourceCode.getText(node.left as Rule.Node);
        const right = sourceCode.getText(node.right as Rule.Node);
        report(node, 'exponent', [
          {
            desc: 'Change to Math.pow()',
            fix: fixer =>
              fixer.replaceText(node, `Math.pow(${left}, ${right})`),
          },
        ]);
      },
      'AssignmentExpression[operator="**="]'(
        node: ESTree.AssignmentExpression,
      ) {
        report(node, 'exponent');
      },
      ChainExpression(node: ESTree.ChainExpression) {
        report(node, 'optionalChaining');
      },
      'LogicalExpression[operator="??"]'(node: ESTree.LogicalExpression) {
        report(node, 'nullishCoalescing');
      },
      AssignmentExpression(node: ESTree.AssignmentExpression) {
        if (['||=', '&&=', '??='].includes(node.operator)) {
          report(node, 'logicalAssignment');
        }
      },
      CatchClause(node: ESTree.CatchClause) {
        if (node.param) return;
        const catchToken = sourceCode.getFirstToken(node as Rule.Node)!;
        report(catchToken, 'optionalCatchBinding', [
          {
            desc: 'Add a parameter to the catch clause',
            fix: fixer => fixer.insertTextAfter(catchToken, ' (e)'),
          },
        ]);
      },
      TaggedTemplateExpression(node: ESTree.TaggedTemplateExpression) {
        report(node, 'taggedTemplate');
      },
      Literal(node: ESTree.Literal) {
        const raw = node.raw ?? '';
        if ('bigint' in node && node.bigint) {
          report(node, 'bigint');
        } else if (typeof node.value === 'number') {
          const decimal = String(node.value);
          const toDecimal: Rule.SuggestionReportDescriptor = {
            desc: `Change to ${decimal}`,
            fix: fixer => fixer.replaceText(node, decimal),
          };
          if (/^0[bB]/.test(raw)) report(node, 'binaryLiteral', [toDecimal]);
          else if (/^0[oO]/.test(raw))
            report(node, 'octalLiteral', [toDecimal]);
          if (raw.includes('_')) {
            report(node, 'numericSeparator', [
              {
                desc: `Change to ${raw.replace(/_/g, '')}`,
                fix: fixer => fixer.replaceText(node, raw.replace(/_/g, '')),
              },
            ]);
          }
        } else if ('regex' in node && node.regex) {
          for (const flag of node.regex.flags) {
            const feature = regexFlagFeatures[flag];
            if (feature) report(node, feature);
          }
          for (const feature of regexFeatures(node.regex.pattern)) {
            report(node, feature);
          }
        }
      },
    };
  },
};

// ---------------------------------------------------------------------------
// apigee/rhino-template

/** Expressions that need no parentheses as operands of `+`. */
const tightExpressions = new Set([
  'Identifier',
  'Literal',
  'MemberExpression',
  'CallExpression',
  'NewExpression',
  'ThisExpression',
  'TemplateLiteral',
  'ArrayExpression',
  'ObjectExpression',
  'UnaryExpression',
  'UpdateExpression',
  'TaggedTemplateExpression',
]);

/** Writes a string as a JavaScript literal with the given quote. */
export function quoteString(text: string, quote: "'" | '"'): string {
  const escaped = text.replace(/[\\'"\n\r\t\u2028\u2029\0-\x1f]/g, char => {
    switch (char) {
      case '\\':
        return '\\\\';
      case '\n':
        return '\\n';
      case '\r':
        return '\\r';
      case '\t':
        return '\\t';
      case '\u2028':
        return '\\u2028';
      case '\u2029':
        return '\\u2029';
      case "'":
      case '"':
        return char === quote ? `\\${char}` : char;
      default:
        return `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`;
    }
  });
  return `${quote}${escaped}${quote}`;
}

/** Returns the quote that most string literals of the script use. */
function preferredQuote(sourceCode: SourceCode): "'" | '"' {
  let single = 0;
  let double = 0;
  for (const token of sourceCode.ast.tokens) {
    if (token.type !== 'String') continue;
    if (token.value.startsWith("'")) single++;
    else double++;
  }
  return double > single ? '"' : "'";
}

/**
 * Rewrites a template literal as string concatenation that evaluates to the
 * same string in any engine.
 */
export function templateConcatenation(
  node: ESTree.TemplateLiteral & Partial<Rule.NodeParentExtension>,
  sourceCode: SourceCode,
): string {
  const quote = preferredQuote(sourceCode);
  const parts: { text: string; string: boolean }[] = [];
  node.quasis.forEach((quasi, index) => {
    const cooked = quasi.value.cooked ?? quasi.value.raw;
    if (cooked) parts.push({ text: quoteString(cooked, quote), string: true });
    const expression = node.expressions[index];
    if (!expression) return;
    const text = sourceCode.getText(expression as Rule.Node);
    parts.push({
      text: tightExpressions.has(expression.type) ? text : `(${text})`,
      string: false,
    });
  });

  // Concatenation starts with a string, so that numbers are not added
  if (!parts.length || (!parts[0].string && !parts[1]?.string)) {
    parts.unshift({ text: quote + quote, string: true });
  }
  const result = parts.map(part => part.text).join(' + ');
  if (parts.length === 1) return result;

  // Keep the concatenation together where an operator binds more tightly
  const parent = node.parent;
  const needsParentheses =
    !!parent &&
    ((parent.type === 'MemberExpression' && parent.object === node) ||
      ((parent.type === 'CallExpression' || parent.type === 'NewExpression') &&
        parent.callee === node) ||
      parent.type === 'UnaryExpression' ||
      parent.type === 'UpdateExpression' ||
      parent.type === 'AwaitExpression' ||
      (parent.type === 'BinaryExpression' &&
        ['*', '/', '%', '**', '-'].includes(parent.operator)));
  return needsParentheses ? `(${result})` : result;
}

const rhinoTemplate: Rule.RuleModule = {
  meta: meta(
    'rhino-template',
    'problem',
    'Template literals that Rhino 1.7.13 does not substitute or cannot compile',
    {
      substitution: '{{message}}',
      multiline: '{{message}}',
    },
  ),
  create(context) {
    const { sourceCode } = context;
    const settings = settingsOf(context);
    return {
      TemplateLiteral(node: ESTree.TemplateLiteral & Rule.NodeParentExtension) {
        if (node.parent.type === 'TaggedTemplateExpression') return;
        const multiline = node.quasis.some(quasi =>
          /[\r\n\u2028\u2029]/.test(quasi.value.raw),
        );
        let messageId: 'substitution' | 'multiline';
        let message: string | undefined;
        if (multiline) {
          messageId = 'multiline';
          message =
            failingVersions('multi-line template literal', settings.versions)
              .length > 0
              ? 'Rhino 1.7.13 cannot compile template literals that span lines, so the deployment fails.'
              : undefined;
        } else if (node.expressions.length) {
          messageId = 'substitution';
          message =
            failingVersions('template literal', settings.versions).length > 0
              ? 'Rhino 1.7.13 does not substitute ${…} in template literals: this string keeps the literal text.'
              : undefined;
        } else {
          return;
        }
        if (!message) return;
        context.report({
          node,
          messageId,
          data: { message },
          suggest: [
            {
              desc: 'Convert to string concatenation',
              fix: fixer =>
                fixer.replaceText(
                  node,
                  templateConcatenation(node, sourceCode),
                ),
            },
          ],
        });
      },
    };
  },
};

// ---------------------------------------------------------------------------
// apigee/rhino-unicode-escape

// A \u{…} escape whose backslash is not itself escaped
const codePointEscape = /(?<!\\)((?:\\\\)*)\\u\{([0-9a-fA-F]+)\}/g;

/** Rewrites \u{…} escapes as \uXXXX, with surrogate pairs where needed. */
function fixedEscapes(raw: string): string {
  return raw.replace(codePointEscape, (_, backslashes: string, hex: string) => {
    const codePoint = Number.parseInt(hex, 16);
    const units =
      codePoint > 0xffff
        ? [
            0xd800 + ((codePoint - 0x10000) >> 10),
            0xdc00 + ((codePoint - 0x10000) & 0x3ff),
          ]
        : [codePoint];
    return (
      backslashes +
      units
        .map(unit => `\\u${unit.toString(16).toUpperCase().padStart(4, '0')}`)
        .join('')
    );
  });
}

const rhinoUnicodeEscape: Rule.RuleModule = {
  meta: meta(
    'rhino-unicode-escape',
    'problem',
    'Code point escapes that Rhino 1.7.13 reads as plain text',
    {
      escape:
        'Rhino 1.7.13 reads \\u{…} as the text u{…}, not as a character. Use \\uXXXX escapes.',
    },
  ),
  create(context) {
    const settings = settingsOf(context);
    const check = (node: ESTree.Node, raw: string, range: [number, number]) => {
      codePointEscape.lastIndex = 0;
      if (!codePointEscape.test(raw)) return;
      if (
        !failingVersions('unicode code point escape', settings.versions).length
      ) {
        return;
      }
      context.report({
        node,
        messageId: 'escape',
        suggest: [
          {
            desc: 'Change to \\uXXXX escapes',
            fix: fixer => fixer.replaceTextRange(range, fixedEscapes(raw)),
          },
        ],
      });
    };
    return {
      Literal(node: ESTree.Literal) {
        if (typeof node.value === 'string' && node.raw) {
          check(node, node.raw, node.range!);
        }
      },
      TemplateElement(node: ESTree.TemplateElement) {
        // The element's range includes the delimiters around the raw text
        const [start, end] = node.range!;
        const text = context.sourceCode.text.slice(start, end);
        const offset = text.indexOf(node.value.raw);
        if (offset < 0) return;
        check(node, node.value.raw, [
          start + offset,
          start + offset + node.value.raw.length,
        ]);
      },
    };
  },
};

// ---------------------------------------------------------------------------
// apigee/rhino-const

type FunctionNode = ESTree.Program | ESTree.Function;

/** Returns whether a declaration lies in a loop body of its own function. */
function inLoopBody(node: ESTree.Node & Rule.NodeParentExtension): boolean {
  let child: Rule.Node = node as Rule.Node;
  for (let parent = child.parent; parent; parent = parent.parent) {
    switch (parent.type) {
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
      case 'Program':
        return false;
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement':
      case 'WhileStatement':
      case 'DoWhileStatement':
        if (parent.body === child) return true;
        break;
    }
    child = parent;
  }
  return false;
}

const rhinoConst: Rule.RuleModule = {
  meta: meta(
    'rhino-const',
    'problem',
    'const declarations that Rhino 1.7.13 scopes to the whole function',
    {
      loop: 'Rhino 1.7.13 assigns {{name}} only in the first loop iteration, because it scopes const to the whole function; later iterations keep the first value.',
      redeclared:
        'Rhino 1.7.13 scopes const to the whole function, so declaring {{name}} again in it throws "TypeError: redeclaration" when the function runs.',
    },
  ),
  create(context) {
    const { sourceCode } = context;
    const settings = settingsOf(context);
    const letWorks = !failingVersions('let in loop body', settings.versions)
      .length;
    type Declarations = {
      consts: Map<string, ESTree.VariableDeclaration[]>;
      others: Set<string>;
    };
    const stack: Declarations[] = [];
    const current = () => stack[stack.length - 1];
    const enter = () => stack.push({ consts: new Map(), others: new Set() });
    const exit = () => {
      const { consts, others } = stack.pop()!;
      for (const [name, declarations] of consts) {
        if (declarations.length < 2 && !others.has(name)) continue;
        const reported = others.has(name)
          ? declarations
          : declarations.slice(1);
        for (const declaration of reported) {
          context.report({
            loc: sourceCode.getFirstToken(declaration as Rule.Node)!.loc,
            messageId: 'redeclared',
            data: { name },
            suggest: [
              {
                desc: `Change every const ${name} of this function to var`,
                fix: fixer =>
                  declarations.map(item =>
                    fixer.replaceText(
                      sourceCode.getFirstToken(item as Rule.Node)!,
                      'var',
                    ),
                  ),
              },
            ],
          });
        }
      }
    };
    const declaredNames = (node: ESTree.VariableDeclaration) =>
      sourceCode
        .getDeclaredVariables(node as Rule.Node)
        .map(variable => variable.name);
    return {
      Program: enter,
      'Program:exit': exit,
      ':function'(node: FunctionNode) {
        if (node.type === 'FunctionDeclaration' && node.id) {
          current()?.others.add(node.id.name);
        }
        enter();
      },
      ':function:exit': exit,
      VariableDeclaration(
        node: ESTree.VariableDeclaration & Rule.NodeParentExtension,
      ) {
        const declarations = current();
        if (node.kind === 'var') {
          for (const name of declaredNames(node)) declarations.others.add(name);
          return;
        }
        if (node.kind !== 'const') return;
        // A const in a for…in or for…of head is a syntax error (rhino-syntax)
        const parent = node.parent;
        if (
          (parent.type === 'ForInStatement' ||
            parent.type === 'ForOfStatement') &&
          parent.left === node
        ) {
          return;
        }
        for (const name of declaredNames(node)) {
          declarations.consts.set(name, [
            ...(declarations.consts.get(name) ?? []),
            node,
          ]);
        }
        if (!inLoopBody(node)) return;
        const suggest = [changeKind(sourceCode, node, 'var')];
        if (letWorks) suggest.push(changeKind(sourceCode, node, 'let'));
        context.report({
          loc: sourceCode.getFirstToken(node)!.loc,
          messageId: 'loop',
          data: { name: declaredNames(node).join(', ') },
          suggest,
        });
      },
    };
  },
};

// ---------------------------------------------------------------------------
// apigee/rhino-loop-closure

const rhinoLoopClosure: Rule.RuleModule = {
  meta: {
    ...meta(
      'rhino-loop-closure',
      'problem',
      'Functions that capture the let variable of a for loop, which Rhino 1.7.13 shares between iterations',
      {
        shared:
          'Rhino 1.7.13 shares {{name}} between all iterations of this loop, so functions created in the loop see its last value.',
      },
    ),
    hasSuggestions: false,
  },
  create(context) {
    const { sourceCode } = context;
    return {
      'ForStatement > VariableDeclaration.init[kind="let"]'(
        node: ESTree.VariableDeclaration,
      ) {
        for (const variable of sourceCode.getDeclaredVariables(
          node as Rule.Node,
        )) {
          const captured = variable.references.some(reference => {
            for (
              let scope: Scope.Scope | null = reference.from;
              scope && scope !== variable.scope;
              scope = scope.upper
            ) {
              if (scope.type === 'function') return true;
            }
            return false;
          });
          if (!captured) continue;
          context.report({
            node: variable.identifiers[0],
            messageId: 'shared',
            data: { name: variable.name },
          });
        }
      },
    };
  },
};

// ---------------------------------------------------------------------------
// apigee/rhino-builtins and apigee/rhino-methods

type Builtin = { test?: string; tip?: string };

/** Globals that Apigee's JavaScript lacks, by name. */
/** Looks up a name in a table, ignoring the members of Object.prototype. */
function lookup<T>(
  table: Readonly<Record<string, T>> | undefined,
  name: string | undefined,
): T | undefined {
  return table && name !== undefined && Object.hasOwn(table, name)
    ? table[name]
    : undefined;
}

const missingGlobals: Record<string, Builtin> = {
  Promise: {
    test: 'Promise',
    tip: 'httpClient.get() and send() return an exchange object instead.',
  },
  Proxy: { test: 'Proxy' },
  Reflect: { test: 'Reflect' },
  Symbol: { test: 'Symbol' },
  Map: { test: 'Map', tip: 'Use a plain object.' },
  Set: { test: 'Set', tip: 'Use a plain object.' },
  WeakMap: { test: 'WeakMap' },
  WeakSet: { test: 'WeakSet' },
  ArrayBuffer: { test: 'ArrayBuffer and Uint8Array' },
  Int8Array: { test: 'ArrayBuffer and Uint8Array' },
  Uint8Array: { test: 'ArrayBuffer and Uint8Array' },
  Uint8ClampedArray: { test: 'ArrayBuffer and Uint8Array' },
  Int16Array: { test: 'ArrayBuffer and Uint8Array' },
  Uint16Array: { test: 'ArrayBuffer and Uint8Array' },
  Int32Array: { test: 'ArrayBuffer and Uint8Array' },
  Uint32Array: { test: 'ArrayBuffer and Uint8Array' },
  Float32Array: { test: 'ArrayBuffer and Uint8Array' },
  Float64Array: { test: 'ArrayBuffer and Uint8Array' },
  DataView: { test: 'DataView' },
  globalThis: {
    test: 'globalThis',
    tip: 'At the top level of the script, this is the global object.',
  },
  Intl: { test: 'Intl' },
  console: {
    test: 'console',
    tip: 'Use print(), whose output the Apigee debug tool shows.',
  },
  setTimeout: { test: 'setTimeout', tip: 'Scripts run without timers.' },
  setInterval: { test: 'setTimeout', tip: 'Scripts run without timers.' },
  clearTimeout: { test: 'setTimeout', tip: 'Scripts run without timers.' },
  clearInterval: { test: 'setTimeout', tip: 'Scripts run without timers.' },
  TextEncoder: { test: 'TextEncoder' },
  TextDecoder: { test: 'TextEncoder' },
  btoa: { test: 'btoa/atob' },
  atob: { test: 'btoa/atob' },
  structuredClone: {
    test: 'structuredClone',
    tip: 'Use JSON.parse(JSON.stringify(value)).',
  },
  // Not part of Rhino 1.7.13 at all
  setImmediate: { tip: 'Scripts run without timers.' },
  queueMicrotask: { tip: 'Scripts run without an event loop.' },
  fetch: { tip: 'Use httpClient.' },
  require: { tip: 'Load libraries with IncludeURL in the JavaScript policy.' },
  module: { tip: 'Load libraries with IncludeURL in the JavaScript policy.' },
  exports: { tip: 'Load libraries with IncludeURL in the JavaScript policy.' },
  process: {},
  Buffer: {},
  URL: {},
  URLSearchParams: {},
  SharedArrayBuffer: {},
  Atomics: {},
  BigInt: {},
  BigInt64Array: {},
  BigUint64Array: {},
  WeakRef: {},
  FinalizationRegistry: {},
  AggregateError: {},
};

/** Rhino's Java access, which Apigee blocks. */
const javaGlobals = new Set([
  'java',
  'javax',
  'Packages',
  'JavaImporter',
  'JavaAdapter',
  'importPackage',
  'importClass',
]);

/** Static members that Apigee's JavaScript lacks. */
const missingStatics: Record<string, Record<string, Builtin>> = {
  Object: {
    entries: { test: 'Object.entries', tip: 'Use Object.keys().' },
    values: { test: 'Object.values', tip: 'Use Object.keys().' },
    fromEntries: { test: 'Object.fromEntries' },
    hasOwn: {
      test: 'Object.hasOwn',
      tip: 'Use Object.prototype.hasOwnProperty.call().',
    },
    groupBy: { test: 'Object.groupBy' },
    getOwnPropertyDescriptors: { test: 'Object.getOwnPropertyDescriptors' },
    setPrototypeOf: { test: 'Object.setPrototypeOf' },
  },
  Number: {
    EPSILON: { test: 'Number.EPSILON', tip: 'Use 2.220446049250313e-16.' },
  },
};

/** Globals that the configuration declares so that rhino-builtins reports them. */
export const reportedGlobals = [...Object.keys(missingGlobals), ...javaGlobals];

/** Explains a missing builtin, or returns nothing when it is available. */
function missing(
  name: string,
  builtin: Builtin,
  settings: RuleSettings,
): string | undefined {
  const tip = builtin.tip ? ` ${builtin.tip}` : '';
  if (!builtin.test) return `Apigee's JavaScript has no ${name}.${tip}`;
  const failing = failingVersions(builtin.test, settings.versions);
  if (!failing.length) return undefined;
  const required = requiredVersion(
    builtin.test,
    failing.map(entry => entry.version),
  );
  return required
    ? `${name} is available only from languageVersion ${required}; ${describeVersions(failing)}.`
    : `Apigee's JavaScript has no ${name}.${tip}`;
}

const rhinoBuiltins: Rule.RuleModule = {
  meta: meta(
    'rhino-builtins',
    'problem',
    "Globals and static members that Apigee's JavaScript lacks",
    { missing: '{{message}}', java: '{{message}}' },
  ),
  create(context) {
    const { sourceCode } = context;
    const settings = settingsOf(context);
    return {
      'Program:exit'(node: ESTree.Program) {
        const globalScope = sourceCode.getScope(node as Rule.Node);
        for (const variable of globalScope.variables) {
          if (variable.defs.length) continue;
          const name = variable.name;
          const builtin = lookup(missingGlobals, name);
          const message = javaGlobals.has(name)
            ? `Apigee blocks Java classes in JavaScript policies, so ${name} cannot be used.`
            : builtin && missing(name, builtin, settings);
          if (!message) continue;
          for (const reference of variable.references) {
            const identifier = reference.identifier as ESTree.Identifier &
              Rule.NodeParentExtension;
            if (
              isTypeofGuarded(
                identifier,
                other =>
                  Object.hasOwn(missingGlobals, other) ||
                  javaGlobals.has(other) ||
                  !globalScope.set.has(other),
              )
            ) {
              continue;
            }
            const suggest: Rule.SuggestionReportDescriptor[] = [];
            const member = identifier.parent;
            const call = member.parent;
            if (
              name === 'console' &&
              member.type === 'MemberExpression' &&
              member.object === identifier &&
              call?.type === 'CallExpression' &&
              call.callee === member &&
              call.arguments.length <= 1
            ) {
              suggest.push({
                desc: 'Change to print()',
                fix: fixer => fixer.replaceText(member, 'print'),
              });
            }
            context.report({
              node: identifier,
              messageId: javaGlobals.has(name) ? 'java' : 'missing',
              data: { message },
              suggest,
            });
          }
        }
      },
      MemberExpression(node: ESTree.MemberExpression) {
        if (node.object.type !== 'Identifier') return;
        const builtin = lookup(
          lookup(missingStatics, node.object.name),
          propertyName(node),
        );
        if (
          !builtin ||
          !isGlobal(sourceCode, node.object) ||
          isFeatureTested(sourceCode, node)
        ) {
          return;
        }
        const message = missing(
          `${node.object.name}.${propertyName(node)}`,
          builtin,
          settings,
        );
        if (message) {
          context.report({ node, messageId: 'missing', data: { message } });
        }
      },
    };
  },
};

/** Prototype methods that Apigee's JavaScript lacks, by method name. */
const missingMethods: Record<
  string,
  { tests: string[]; name: string; tip?: string }
> = {
  flat: { tests: ['Array.prototype.flat'], name: 'Array.prototype.flat()' },
  flatMap: {
    tests: ['Array.prototype.flatMap'],
    name: 'Array.prototype.flatMap()',
  },
  at: {
    tests: ['Array.prototype.at', 'String.prototype.at'],
    name: 'at() on arrays and strings',
  },
  findLast: {
    tests: ['Array.prototype.findLast'],
    name: 'Array.prototype.findLast()',
  },
  findLastIndex: {
    tests: ['Array.prototype.findLastIndex'],
    name: 'Array.prototype.findLastIndex()',
  },
  toSorted: {
    tests: ['Array.prototype.toSorted'],
    name: 'Array.prototype.toSorted()',
  },
  toReversed: {
    tests: ['Array.prototype.toReversed'],
    name: 'Array.prototype.toReversed()',
  },
  replaceAll: {
    tests: ['String.prototype.replaceAll'],
    name: 'String.prototype.replaceAll()',
    tip: 'Use replace() with a global regular expression.',
  },
  matchAll: {
    tests: ['String.prototype.matchAll'],
    name: 'String.prototype.matchAll()',
  },
  isWellFormed: {
    tests: ['String.prototype.isWellFormed'],
    name: 'String.prototype.isWellFormed()',
  },
};

const rhinoMethods: Rule.RuleModule = {
  meta: {
    ...meta(
      'rhino-methods',
      'problem',
      "Method calls that fail if the value is an array or string, whose prototypes in Apigee's JavaScript lack them",
      {
        method:
          "Apigee's JavaScript has no {{name}}, so this call fails if the value is an array or string.{{tip}}",
        log2: 'Math.log2() is imprecise in Rhino 1.7.13: Math.log2(8) returns 2.9999999999999996.',
      },
    ),
    hasSuggestions: false,
  },
  create(context) {
    const { sourceCode } = context;
    const settings = settingsOf(context);
    return {
      'CallExpression > MemberExpression.callee'(
        node: ESTree.MemberExpression,
      ) {
        const method = lookup(missingMethods, propertyName(node));
        if (!method) return;
        if (
          !method.tests.some(
            test => failingVersions(test, settings.versions).length,
          )
        ) {
          return;
        }
        context.report({
          node: node.property,
          messageId: 'method',
          data: { name: method.name, tip: method.tip ? ` ${method.tip}` : '' },
        });
      },
      MemberExpression(node: ESTree.MemberExpression) {
        if (
          node.object.type === 'Identifier' &&
          node.object.name === 'Math' &&
          propertyName(node) === 'log2' &&
          isGlobal(sourceCode, node.object) &&
          failingVersions('Math.log2', settings.versions).length
        ) {
          context.report({ node, messageId: 'log2' });
        }
      },
    };
  },
};

// ---------------------------------------------------------------------------
// Apigee object model rules

/** Returns whether an expression is a message object of the Apigee model. */
function isMessage(sourceCode: SourceCode, node: ESTree.Node): boolean {
  if (node.type === 'Identifier') {
    return (
      (node.name === 'request' || node.name === 'response') &&
      isGlobal(sourceCode, node)
    );
  }
  if (node.type === 'MemberExpression') {
    return (
      node.object.type === 'Identifier' &&
      node.object.name === 'context' &&
      isGlobal(sourceCode, node.object) &&
      /^(?:proxy|target)(?:Request|Response)$/.test(propertyName(node) ?? '')
    );
  }
  return (
    node.type === 'CallExpression' &&
    node.callee.type === 'MemberExpression' &&
    propertyName(node.callee) === 'getResponse'
  );
}

/**
 * Describes an expression that reads a Java value list, such as
 * `properties.name` or `request.headers['host']`, or returns nothing.
 */
function listValue(
  sourceCode: SourceCode,
  node: ESTree.Node,
): string | undefined {
  if (node.type !== 'MemberExpression' || propertyName(node) === undefined) {
    return undefined;
  }
  const { object } = node;
  if (object.type === 'Identifier' && object.name === 'properties') {
    return isGlobal(sourceCode, object)
      ? sourceCode.getText(node as Rule.Node)
      : undefined;
  }
  if (
    object.type === 'MemberExpression' &&
    ['headers', 'queryParams'].includes(propertyName(object) ?? '') &&
    isMessage(sourceCode, object.object)
  ) {
    return sourceCode.getText(node as Rule.Node);
  }
  return undefined;
}

const listValueRule: Rule.RuleModule = {
  meta: {
    ...meta(
      'list-value',
      'problem',
      'Strict comparisons and truth tests of properties, headers, and queryParams values, which Apigee returns as Java lists',
      {
        strict:
          '{{value}} is a Java list, not a string, so {{operator}} is always {{result}}. Use {{loose}} or convert it with String({{value}}).',
        truthy:
          "{{value}} is an object even when it is missing, so this test is always true. Test String({{value}}) !== 'undefined' instead.",
      },
    ),
    hasSuggestions: false,
  },
  create(context) {
    const { sourceCode } = context;
    const truthTest = (node: ESTree.Node | null | undefined) => {
      if (!node) return;
      const value = listValue(sourceCode, node);
      if (value) context.report({ node, messageId: 'truthy', data: { value } });
    };
    return {
      BinaryExpression(node: ESTree.BinaryExpression) {
        if (node.operator !== '===' && node.operator !== '!==') return;
        const value =
          listValue(sourceCode, node.left) ?? listValue(sourceCode, node.right);
        if (!value) return;
        const strict = node.operator === '===';
        context.report({
          node,
          messageId: 'strict',
          data: {
            value,
            operator: node.operator,
            result: strict ? 'false' : 'true',
            loose: strict ? '==' : '!=',
          },
        });
      },
      IfStatement: node => truthTest(node.test),
      WhileStatement: node => truthTest(node.test),
      DoWhileStatement: node => truthTest(node.test),
      ForStatement: node => truthTest(node.test),
      ConditionalExpression: node => truthTest(node.test),
      'UnaryExpression[operator="!"]'(node: ESTree.UnaryExpression) {
        truthTest(node.argument);
      },
      LogicalExpression(node: ESTree.LogicalExpression) {
        if (node.operator !== '??') truthTest(node.left);
      },
    };
  },
};

const statusCode: Rule.RuleModule = {
  meta: meta(
    'status-code',
    'problem',
    'Strict comparisons of status.code with numbers, which are always false because Apigee returns the code as a string',
    {
      string:
        "status.code is a string in Apigee, so {{operator}} {{code}} is always {{result}}. Compare with '{{code}}'.",
    },
  ),
  create(context) {
    const isStatusCode = (node: ESTree.Node) =>
      node.type === 'MemberExpression' &&
      propertyName(node) === 'code' &&
      node.object.type === 'MemberExpression' &&
      propertyName(node.object) === 'status';
    return {
      BinaryExpression(node: ESTree.BinaryExpression) {
        if (node.operator !== '===' && node.operator !== '!==') return;
        const pairs: [ESTree.Node, ESTree.Node][] = [
          [node.left, node.right],
          [node.right, node.left],
        ];
        for (const [code, other] of pairs) {
          if (
            !isStatusCode(code) ||
            other.type !== 'Literal' ||
            typeof other.value !== 'number'
          ) {
            continue;
          }
          const value = String(other.value);
          context.report({
            node,
            messageId: 'string',
            data: {
              operator: node.operator,
              code: value,
              result: node.operator === '===' ? 'false' : 'true',
            },
            suggest: [
              {
                desc: `Change to '${value}'`,
                fix: fixer => fixer.replaceText(other, `'${value}'`),
              },
            ],
          });
          return;
        }
      },
    };
  },
};

const hashChain: Rule.RuleModule = {
  meta: {
    ...meta(
      'hash-chain',
      'problem',
      'Calls on the result of update() of crypto hash objects, which returns undefined in Apigee',
      {
        chained:
          'update() returns undefined in Apigee, so calling {{method}}() on its result fails. Call update() and {{method}}() on the hash object in separate statements.',
      },
    ),
    hasSuggestions: false,
  },
  create(context) {
    return {
      'CallExpression > MemberExpression.callee'(
        node: ESTree.MemberExpression,
      ) {
        const method = propertyName(node);
        if (!method || !['update', 'digest', 'digest64'].includes(method)) {
          return;
        }
        const inner = node.object;
        if (
          inner.type === 'CallExpression' &&
          inner.callee.type === 'MemberExpression' &&
          propertyName(inner.callee) === 'update'
        ) {
          context.report({ node, messageId: 'chained', data: { method } });
        }
      },
    };
  },
};

/** Replaces week-year and day-of-year letters outside quoted text. */
function fixedDatePattern(pattern: string): string {
  let quoted = false;
  let result = '';
  for (const char of pattern) {
    if (char === "'") quoted = !quoted;
    result += quoted ? char : char === 'Y' ? 'y' : char === 'D' ? 'd' : char;
  }
  return result;
}

const dateFormat: Rule.RuleModule = {
  meta: meta(
    'date-format',
    'problem',
    'crypto.dateFormat() patterns with Y or D, which mean week-based year and day of the year in Java date patterns',
    {
      pattern:
        'crypto.dateFormat() takes a Java date pattern, in which Y is the week-based year and D the day of the year. Use y and d for the calendar year and day.',
    },
  ),
  create(context) {
    const { sourceCode } = context;
    return {
      CallExpression(node: ESTree.CallExpression) {
        const { callee } = node;
        if (
          callee.type !== 'MemberExpression' ||
          propertyName(callee) !== 'dateFormat' ||
          callee.object.type !== 'Identifier' ||
          callee.object.name !== 'crypto' ||
          !isGlobal(sourceCode, callee.object)
        ) {
          return;
        }
        const pattern = node.arguments[0];
        if (pattern?.type !== 'Literal' || typeof pattern.value !== 'string') {
          return;
        }
        const fixed = fixedDatePattern(pattern.value);
        if (fixed === pattern.value) return;
        const quote = pattern.raw?.startsWith('"') ? '"' : "'";
        context.report({
          node: pattern,
          messageId: 'pattern',
          suggest: [
            {
              desc: `Change to ${quoteString(fixed, quote)}`,
              fix: fixer =>
                fixer.replaceText(pattern, quoteString(fixed, quote)),
            },
          ],
        });
      },
    };
  },
};

/** Matches the documented read-only variables; braces stand for a segment. */
const readOnlyVariables = new RegExp(
  `^(?:${readOnlyData.variables
    .map(name =>
      name
        .split(/(\{[^}]+\})/)
        .map(part =>
          part.startsWith('{')
            ? '[^.]+'
            : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
        )
        .join(''),
    )
    .join('|')})$`,
);

/** Returns whether Apigee ignores writes to a flow variable. */
export function isReadOnlyVariable(name: string): boolean {
  return readOnlyVariables.test(name);
}

const readOnlyVariable: Rule.RuleModule = {
  meta: {
    ...meta(
      'read-only-variable',
      'problem',
      'context.setVariable() calls on read-only flow variables, which Apigee ignores',
      {
        readOnly:
          'Apigee ignores context.setVariable() on {{name}}, which is read-only.',
      },
    ),
    hasSuggestions: false,
  },
  create(context) {
    const { sourceCode } = context;
    return {
      CallExpression(node: ESTree.CallExpression) {
        const { callee } = node;
        const name = node.arguments[0];
        if (
          callee.type !== 'MemberExpression' ||
          propertyName(callee) !== 'setVariable' ||
          callee.object.type !== 'Identifier' ||
          callee.object.name !== 'context' ||
          !isGlobal(sourceCode, callee.object) ||
          name?.type !== 'Literal' ||
          typeof name.value !== 'string' ||
          !isReadOnlyVariable(name.value)
        ) {
          return;
        }
        context.report({
          node: name,
          messageId: 'readOnly',
          data: { name: name.value },
        });
      },
    };
  },
};

const waitForComplete: Rule.RuleModule = {
  meta: {
    ...meta(
      'wait-for-complete',
      'suggestion',
      'httpClient exchanges that block with waitForComplete(), a documented Apigee antipattern',
      {
        blocking:
          'waitForComplete() blocks a thread of the message processor until the call ends, a documented Apigee antipattern. Pass a callback to httpClient.get() instead.',
      },
    ),
    hasSuggestions: false,
  },
  create(context) {
    return {
      'CallExpression > MemberExpression.callee'(
        node: ESTree.MemberExpression,
      ) {
        if (propertyName(node) === 'waitForComplete') {
          context.report({ node: node.property, messageId: 'blocking' });
        }
      },
    };
  },
};

/** Returns the feature tests that the rules look up in the Rhino data. */
export function referencedTests(): string[] {
  return [
    ...new Set([
      ...Object.values(syntaxFeatures).map(feature => feature.test),
      ...Object.values(missingGlobals).flatMap(builtin => builtin.test ?? []),
      ...Object.values(missingStatics).flatMap(members =>
        Object.values(members).flatMap(builtin => builtin.test ?? []),
      ),
      ...Object.values(missingMethods).flatMap(method => method.tests),
      'template literal',
      'multi-line template literal',
      'unicode code point escape',
      'let in loop body',
      'Math.log2',
    ]),
  ];
}

// ---------------------------------------------------------------------------
// Implicit globals

const implicitGlobal: Rule.RuleModule = {
  meta: meta(
    'implicit-global',
    'suggestion',
    'Assignments to undeclared names, which create globals of the policy',
    {
      implicit:
        "{{name}} is assigned without a declaration, so it becomes a global that the policy's other scripts share.",
    },
  ),
  create(context) {
    const names = settingsOf(context).implicitGlobals ?? [];
    return {
      'Program:exit'(program: ESTree.Program) {
        if (!names.length) return;
        const globalScope = context.sourceCode.getScope(program as Rule.Node);
        for (const name of names) {
          const first = globalScope.set
            .get(name)
            ?.references.find(reference => reference.isWrite());
          if (!first) continue;
          const identifier = first.identifier as ESTree.Identifier & Linked;
          const statement = identifier.parent;
          // A top-level assignment can declare the name in place
          const inPlace =
            (statement?.type === 'AssignmentExpression' &&
              statement.operator === '=' &&
              statement.left === identifier &&
              (statement.parent?.type === 'ExpressionStatement' ||
                (statement.parent?.type === 'ForStatement' &&
                  statement.parent.init === statement)) &&
              context.sourceCode.getScope(identifier as Rule.Node).type ===
                'global') ||
            ((statement?.type === 'ForInStatement' ||
              statement?.type === 'ForOfStatement') &&
              statement.left === identifier &&
              context.sourceCode.getScope(identifier as Rule.Node).type ===
                'global');
          const firstStatement = program.body[0];
          context.report({
            node: identifier,
            messageId: 'implicit',
            data: { name },
            suggest: [
              {
                desc: `Declare ${name} with var`,
                fix: fixer =>
                  inPlace
                    ? fixer.insertTextBefore(identifier, 'var ')
                    : fixer.insertTextBefore(
                        firstStatement as Rule.Node,
                        `var ${name};\n`,
                      ),
              },
            ],
          });
        }
      },
    };
  },
};

/** The rules of the `apigee` plugin, by name without the prefix. */
export const apigeeRules: Record<string, Rule.RuleModule> = {
  'rhino-syntax': rhinoSyntax,
  'rhino-template': rhinoTemplate,
  'rhino-unicode-escape': rhinoUnicodeEscape,
  'rhino-const': rhinoConst,
  'rhino-loop-closure': rhinoLoopClosure,
  'rhino-builtins': rhinoBuiltins,
  'rhino-methods': rhinoMethods,
  'list-value': listValueRule,
  'status-code': statusCode,
  'hash-chain': hashChain,
  'date-format': dateFormat,
  'read-only-variable': readOnlyVariable,
  'wait-for-complete': waitForComplete,
  'implicit-global': implicitGlobal,
};
