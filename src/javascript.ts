import { readdir } from 'node:fs/promises';
import path from 'node:path';
import type { Linter as LinterTypes } from 'eslint';
import { findBundleRoot, isNotFound } from './bundle';
import type { TextEdit } from './fixes';
import {
  apigeeRules,
  failingVersions,
  languageVersions,
  reportedGlobals,
  requiredVersion,
  rulesDocumentation,
  syntaxFeatureTest,
  type LanguageVersion,
  type ScriptVersion,
} from './javascriptRules';
import type { LintIssue } from './linter';
import { parseXml, type XmlNode } from './xml';

/** Reads a file; the extension prefers the unsaved text of open editors. */
export type Reader = (file: string) => Promise<string>;

/** A quick fix for a script finding. */
export type ScriptFix = {
  title: string;
  /** Edits of the script itself. */
  edits: TextEdit[];
  /** Sets the languageVersion of these policy files. */
  languageVersion?: { version: LanguageVersion; policies: string[] };
  preferred?: boolean;
};

/** A finding in a script with its quick fixes. */
export type ScriptIssue = LintIssue & { fixes: ScriptFix[] };

/** A JavaScript policy of the bundle that runs a script. */
export type ScriptPolicy = {
  name: string;
  file: string;
  version: LanguageVersion;
  /** The policy's scripts in load order: IncludeURL files, then ResourceURL. */
  scripts: string[];
};

export type ScriptOptions = {
  read: Reader;
  /** ESLint rule settings that override the defaults. */
  rules?: LinterTypes.RulesRecord;
  /** Rule IDs to leave out, compared ignoring case. */
  ignored?: ReadonlySet<string>;
};

/** Rule ID of findings for scripts that do not parse. */
export const parseErrorRule = 'parse-error';

/** Rule ID of the finding for rule settings that ESLint rejects. */
export const settingsRule = 'invalid-settings';

/** The rules and severities that apply unless the settings change them. */
export const defaultRules: LinterTypes.RulesRecord = {
  'apigee/rhino-syntax': 'error',
  'apigee/rhino-template': 'error',
  'apigee/rhino-unicode-escape': 'error',
  'apigee/rhino-const': 'error',
  'apigee/rhino-loop-closure': 'warn',
  'apigee/rhino-builtins': 'error',
  'apigee/rhino-methods': 'warn',
  'apigee/list-value': 'error',
  'apigee/status-code': 'warn',
  'apigee/hash-chain': 'error',
  'apigee/date-format': 'warn',
  'apigee/read-only-variable': 'warn',
  'apigee/wait-for-complete': 'warn',
  // ESLint's problem rules; no style rules
  'for-direction': 'error',
  'getter-return': 'error',
  'no-compare-neg-zero': 'error',
  'no-cond-assign': 'error',
  'no-const-assign': 'error',
  'no-constant-binary-expression': 'error',
  'no-delete-var': 'error',
  'no-dupe-args': 'error',
  'no-dupe-else-if': 'error',
  'no-dupe-keys': 'error',
  'no-duplicate-case': 'error',
  'no-empty-character-class': 'error',
  'no-ex-assign': 'error',
  'no-fallthrough': 'warn',
  'no-func-assign': 'error',
  'no-global-assign': 'error',
  'no-invalid-regexp': 'error',
  'no-loss-of-precision': 'error',
  'no-obj-calls': 'error',
  'no-redeclare': ['error', { builtinGlobals: false }],
  'no-self-assign': 'error',
  'no-self-compare': 'warn',
  'no-setter-return': 'error',
  'no-shadow-restricted-names': 'error',
  'no-sparse-arrays': 'warn',
  'no-undef': 'error',
  'no-unexpected-multiline': 'error',
  'no-unreachable': 'warn',
  'no-unsafe-finally': 'error',
  'no-unsafe-negation': 'error',
  'no-unused-labels': 'warn',
  'no-unused-vars': [
    'warn',
    { vars: 'local', args: 'none', caughtErrors: 'none' },
  ],
  'use-isnan': 'error',
  'valid-typeof': 'error',
};

/** Globals of Apigee's JavaScript policy and of Rhino. */
const runtimeGlobals: Record<string, 'readonly' | 'writable'> = {
  context: 'readonly',
  crypto: 'readonly',
  httpClient: 'readonly',
  print: 'readonly',
  properties: 'readonly',
  Request: 'readonly',
  request: 'readonly',
  response: 'readonly',
  error: 'writable',
  // E4X and Rhino extensions
  XML: 'readonly',
  XMLList: 'readonly',
  Namespace: 'readonly',
  QName: 'readonly',
  isXMLName: 'readonly',
  uneval: 'readonly',
  Iterator: 'readonly',
  StopIteration: 'readonly',
  Continuation: 'readonly',
  // Declared so that apigee/rhino-builtins explains them instead of no-undef
  ...Object.fromEntries(reportedGlobals.map(name => [name, 'readonly'])),
};

export { isBundleScript } from './scriptLocation';

/** A policy file of a bundle with its parsed root element. */
export type PolicyFile = { file: string; root: XmlNode | undefined };

/**
 * Describes a JavaScript policy with its scripts, or returns nothing for
 * other policies.
 */
export function javascriptPolicy(
  { file, root }: PolicyFile,
  bundleRoot: string,
): ScriptPolicy | undefined {
  if (root?.name !== 'Javascript') return undefined;
  const scriptDirectory = path.join(bundleRoot, 'resources', 'jsc');
  const scripts = ['IncludeURL', 'ResourceURL'].flatMap(name =>
    root.children
      .filter(child => child.name === name)
      .map(child => /^jsc:\/\/(.+)$/.exec(child.text?.value ?? '')?.[1])
      .filter((url): url is string => Boolean(url))
      .map(url => path.join(scriptDirectory, url)),
  );
  const attribute = (name: string) =>
    root.attributes.find(item => item.name === name)?.value;
  const declared = attribute('languageVersion');
  return {
    name: attribute('name') ?? path.basename(file, path.extname(file)),
    file,
    version: languageVersions.includes(declared as LanguageVersion)
      ? (declared as LanguageVersion)
      : 'VERSION_DEFAULT',
    scripts,
  };
}

/** Finds the JavaScript policies among a bundle's policy files that run a script. */
export function policiesRunning(
  file: string,
  policyFiles: readonly PolicyFile[],
): ScriptPolicy[] {
  const bundleRoot = findBundleRoot(file);
  if (!bundleRoot) return [];
  const target = path.resolve(file).toLowerCase();
  return policyFiles
    .map(policyFile => javascriptPolicy(policyFile, bundleRoot))
    .filter(
      (policy): policy is ScriptPolicy =>
        policy !== undefined &&
        policy.scripts.some(
          script => path.resolve(script).toLowerCase() === target,
        ),
    );
}

/** Finds the JavaScript policies of the bundle that load a script. */
export async function scriptPolicies(
  file: string,
  read: Reader,
): Promise<ScriptPolicy[]> {
  const bundleRoot = findBundleRoot(file);
  if (!bundleRoot) return [];
  const directory = path.join(bundleRoot, 'policies');
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  const policyFiles: PolicyFile[] = [];
  for (const entry of entries.sort()) {
    if (!entry.toLowerCase().endsWith('.xml')) continue;
    const policyFile = path.join(directory, entry);
    try {
      policyFiles.push({
        file: policyFile,
        root: parseXml(await read(policyFile)).root,
      });
    } catch {
      continue;
    }
  }
  return policiesRunning(file, policyFiles);
}

/**
 * Builds the edit that sets a policy's languageVersion, replacing the
 * attribute's value or adding the attribute after the element name.
 */
export function languageVersionEdit(
  xml: string,
  version: LanguageVersion,
): TextEdit | undefined {
  const root = parseXml(xml).root;
  if (root?.name !== 'Javascript') return undefined;
  const attribute = root.attributes.find(
    item => item.name === 'languageVersion',
  );
  if (attribute?.valueStart !== undefined && attribute.valueEnd !== undefined) {
    return {
      start: attribute.valueStart,
      end: attribute.valueEnd,
      text: version,
    };
  }
  return {
    start: root.nameEnd,
    end: root.nameEnd,
    text: ` languageVersion="${version}"`,
  };
}

type LinterInstance = InstanceType<typeof import('./eslint').Linter>;
let linterInstance: LinterInstance | undefined;

/** Loads ESLint on first use from its own bundle next to this file. */
function eslint(): LinterInstance {
  if (!linterInstance) {
    // The computed path keeps esbuild from bundling ESLint into this file
    const { Linter } = require(
      path.join(__dirname, 'eslint'),
    ) as typeof import('./eslint');
    linterInstance = new Linter({ configType: 'flat' });
  }
  return linterInstance;
}

// Top-level names of library scripts, by file, for their last text
const libraryNames = new Map<string, { text: string; names: string[] }>();

/** Returns the globals that a script declares or assigns at the top level. */
function topLevelNames(file: string, text: string): string[] {
  const cached = libraryNames.get(file);
  if (cached?.text === text) return cached.names;
  const linter = eslint();
  linter.verify(text, [
    { languageOptions: { ecmaVersion: 'latest', sourceType: 'script' } },
  ]);
  const globalScope = linter.getSourceCode()?.scopeManager.globalScope;
  const implicit = (
    globalScope as unknown as { implicit?: { variables: { name: string }[] } }
  )?.implicit;
  const names = globalScope
    ? [
        ...globalScope.variables
          .filter(variable => variable.defs.length)
          .map(variable => variable.name),
        ...(implicit?.variables.map(variable => variable.name) ?? []),
      ]
    : [];
  libraryNames.set(file, { text, names });
  return names;
}

/** Collects the globals that the other scripts of the policies define. */
async function libraryGlobals(
  file: string,
  policies: readonly ScriptPolicy[],
  read: Reader,
): Promise<string[]> {
  const target = path.resolve(file).toLowerCase();
  const others = new Set(
    policies.flatMap(policy =>
      policy.scripts.filter(
        script => path.resolve(script).toLowerCase() !== target,
      ),
    ),
  );
  const names = await Promise.all(
    [...others].map(async script => {
      try {
        return topLevelNames(script, await read(script));
      } catch {
        return [];
      }
    }),
  );
  return [...new Set(names.flat())];
}

/** Converts 1-based lines and columns of a text to offsets. */
function offsets(text: string): (line: number, column: number) => number {
  const starts = [0];
  for (const match of text.matchAll(/\r\n|[\r\n\u2028\u2029]/g)) {
    starts.push(match.index + match[0].length);
  }
  return (line, column) =>
    Math.min((starts[line - 1] ?? text.length) + column - 1, text.length);
}

/** Returns a link to the documentation of a rule. */
function ruleDocumentation(rule: string): string | undefined {
  if (rule.startsWith('apigee/')) {
    return `${rulesDocumentation}#${rule.slice('apigee/'.length)}`;
  }
  return rule === parseErrorRule || rule === settingsRule
    ? undefined
    : `https://eslint.org/docs/latest/rules/${rule}`;
}

/**
 * Builds the edit that suppresses a rule on the line containing the offset,
 * extending an `eslint-disable-next-line` comment on the previous line.
 */
export function scriptDisableEdit(
  code: string,
  offset: number,
  rule: string,
): TextEdit | undefined {
  const lineStart = code.lastIndexOf('\n', offset - 1) + 1;
  const lineEnding = code.includes('\r\n') ? '\r\n' : '\n';
  if (lineStart > 0) {
    const previousEnd =
      code[lineStart - 2] === '\r' ? lineStart - 2 : lineStart - 1;
    const previousStart = code.lastIndexOf('\n', previousEnd - 1) + 1;
    const previous = code.slice(previousStart, previousEnd);
    const directive =
      /^(\s*\/\/\s*eslint-disable-next-line\s+)([^]*?)(\s+--[^]*)?$/.exec(
        previous,
      );
    if (directive) {
      const rules = directive[2].split(',').map(item => item.trim());
      if (rules.includes(rule)) return undefined;
      return {
        start: previousStart,
        end: previousEnd,
        text: `${directive[1]}${[...rules, rule].join(', ')}${directive[3] ?? ''}`,
      };
    }
  }
  const indentation = /^[ \t]*/.exec(code.slice(lineStart))?.[0] ?? '';
  return {
    start: lineStart,
    end: lineStart,
    text: `${indentation}// eslint-disable-next-line ${rule}${lineEnding}`,
  };
}

/** Recognizes a parse error at E4X XML or a for each…in loop. */
function rhinoOnlySyntax(code: string, offset: number): boolean {
  return (
    /^<[A-Za-z_]/.test(code.slice(offset)) ||
    /\bfor\s+each\s*$/.test(code.slice(Math.max(0, offset - 20), offset + 4))
  );
}

/**
 * Lints a JavaScript resource for Apigee's Rhino engine, with the language
 * versions of the policies that run it and the globals of their other scripts.
 */
export async function lintScript(
  code: string,
  file: string,
  { read, rules = {}, ignored = new Set() }: ScriptOptions,
): Promise<ScriptIssue[]> {
  const policies = await scriptPolicies(file, read);
  const versions: ScriptVersion[] = policies.map(policy => ({
    version: policy.version,
    policy: policy.name,
  }));
  const globals = {
    ...runtimeGlobals,
    ...Object.fromEntries(
      (await libraryGlobals(file, policies, read)).map(name => [
        name,
        'writable' as const,
      ]),
    ),
  };
  const config: LinterTypes.Config[] = [
    {
      languageOptions: { ecmaVersion: 'latest', sourceType: 'script', globals },
      linterOptions: { reportUnusedDisableDirectives: 'off' },
      plugins: { apigee: { rules: apigeeRules } },
      settings: { apigee: { versions } },
      rules: defaultRules,
    },
    // A separate object keeps a rule's default options when only its
    // severity changes
    { rules },
  ];
  const filename = path.basename(file);
  let messages: LinterTypes.LintMessage[];
  let settingsProblem: string | undefined;
  try {
    messages = eslint().verify(code, config, { filename });
  } catch (error) {
    // Rule settings that ESLint rejects fall back to the defaults
    settingsProblem = (error as Error).message.split('\n')[0];
    messages = eslint().verify(code, config.slice(0, 1), { filename });
  }

  const toOffset = offsets(code);
  const skipped = new Set([...ignored].map(rule => rule.toUpperCase()));
  const issues: ScriptIssue[] = [];
  if (settingsProblem) {
    issues.push({
      rule: settingsRule,
      message: `The JavaScript rule settings are invalid, so the defaults apply: ${settingsProblem}`,
      start: 0,
      end: Math.min(1, code.length),
      severity: 'warning',
      fixes: [],
    });
  }
  for (const message of messages) {
    const start = toOffset(message.line, message.column);
    const end = message.endLine
      ? toOffset(message.endLine, message.endColumn ?? message.column)
      : Math.min(start + 1, code.length);
    if (message.fatal) {
      if (skipped.has(parseErrorRule.toUpperCase())) continue;
      const rhinoOnly = rhinoOnlySyntax(code, start);
      issues.push({
        rule: parseErrorRule,
        message: rhinoOnly
          ? 'Apigee Tools cannot parse E4X XML literals or for each…in loops, which Rhino runs, so this script is not checked.'
          : message.message,
        start,
        end: Math.max(end, start + 1),
        severity: rhinoOnly ? 'warning' : 'error',
        fixes: [],
      });
      continue;
    }
    const rule = message.ruleId ?? parseErrorRule;
    if (skipped.has(rule.toUpperCase())) continue;
    const fixes: ScriptFix[] = (message.suggestions ?? []).map(suggestion => ({
      title: suggestion.desc,
      edits: [
        {
          start: suggestion.fix.range[0],
          end: suggestion.fix.range[1],
          text: suggestion.fix.text,
        },
      ],
    }));

    // Raise the languageVersion of the policies that lack a feature
    const test =
      rule === 'apigee/rhino-syntax' && message.messageId
        ? syntaxFeatureTest(message.messageId)
        : undefined;
    if (test) {
      const failing = failingVersions(test, versions);
      const version = requiredVersion(
        test,
        failing.map(entry => entry.version),
      );
      const names = failing.flatMap(entry => entry.policy ?? []);
      if (version && names.length) {
        fixes.push({
          title: `Set languageVersion to ${version} in ${names.length > 2 ? `${names.length} policies` : names.join(' and ')}`,
          edits: [],
          languageVersion: {
            version,
            policies: policies
              .filter(policy => names.includes(policy.name))
              .map(policy => policy.file),
          },
        });
      }
    }
    if (fixes.length) fixes[0].preferred = true;
    const disable = scriptDisableEdit(code, start, rule);
    if (disable) {
      fixes.push({ title: `Disable ${rule} for this line`, edits: [disable] });
    }
    issues.push({
      rule,
      message: message.message,
      start,
      end: Math.max(end, start + 1),
      severity: message.severity === 2 ? 'error' : 'warning',
      source: ruleDocumentation(rule),
      fixes,
    });
  }
  return issues;
}
