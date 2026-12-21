import fs from 'node:fs';
import path from 'node:path';
import type * as ts from 'typescript6';
import flowVariables from '../data/javascript/flow-variables.json';
import policyVariables from '../data/policy-variables.json';
import { findBundleRoot } from './bundle';
import {
  isBundleScript,
  policiesRunning,
  rhinoOnlySyntax,
  type PolicyFile,
  type ScriptPolicy,
} from './javascript';
import {
  failingVersions,
  isReadOnlyVariable,
  reportedGlobals,
} from './javascriptRules';
import { parseXml, type XmlNode, type XmlText } from './xml';

type TypeScript = typeof ts;

/** The text and version of a file that an editor holds. */
export type OpenDocument = { version: string; snapshot: ts.IScriptSnapshot };

/** Finds the editor's text of a file, or nothing for files on disk only. */
export type Documents = (file: string) => OpenDocument | undefined;

/** A range of a file that a definition points to. */
type Location = { file: string; start: number; length: number };

/** A documented flow variable or variable pattern. */
type Entry = {
  name: string;
  type?: string;
  readOnly?: boolean;
  scope?: string;
  description: string;
  source: string;
  fault?: boolean;
};

const documented = flowVariables as {
  variables: Entry[];
  policies: Record<string, Entry[]>;
};
const prefixesByPolicy: Record<string, string[]> = policyVariables.prefixes;
const policyPrefixSet = new Set(
  Object.values(prefixesByPolicy)
    .flat()
    .map(prefix => prefix.toLowerCase()),
);

/** Built-ins that Rhino lacks, which lib.es5.d.ts declares nonetheless. */
const hiddenGlobals = new Set(reportedGlobals);

/** Built-in constructors, which completions show as classes. */
const constructors = new Set([
  'Array',
  'Boolean',
  'Date',
  'Error',
  'EvalError',
  'Function',
  'Number',
  'Object',
  'RangeError',
  'ReferenceError',
  'RegExp',
  'Request',
  'String',
  'SyntaxError',
  'TypeError',
  'URIError',
  'XML',
]);

/** Built-in objects that only group functions, shown as modules. */
const namespaces = new Set(['JSON', 'Math']);

/** The objects and functions that Apigee adds to Rhino's globals. */
const apigeeGlobals = new Set([
  'context',
  'crypto',
  'httpClient',
  'print',
  'properties',
  'request',
  'Request',
  'response',
]);

/** Keywords of syntax that Rhino does not compile in any languageVersion. */
const hiddenKeywords = new Set([
  'async',
  'await',
  'class',
  'export',
  'extends',
  'import',
  'super',
  'yield',
]);

const placeholder = /\{[^{}]+\}/;
const variableMethods = /^(?:get|set|remove)Variable$/;
const setVariableCalls = /\bsetVariable\s*\(\s*(['"])([^'"\\\r\n]+)\1/g;
/** How long a bundle's policies and scripts count as current. */
const bundleLifetime = 2000;
/** How many script language services stay in memory. */
const maximumPrograms = 30;
/** How many sources of a flow variable its completion names. */
const maximumSources = 2;

/** Uses forward slashes, which TypeScript's file names use on all platforms. */
const normalize = (file: string) => file.replace(/\\/g, '/');

/** Writes text for a JSDoc comment. */
const jsDoc = (text: string) => text.replace(/\*\//g, '*\\/');

/**
 * Suggestions whose fixes write syntax that Rhino lacks: ES modules (80001,
 * 80005), classes (80002), and async functions (80006).
 */
const unsupportedSuggestions = new Set([80001, 80002, 80005, 80006]);

/** Refactorings that write syntax Rhino lacks or modules. */
const unsupportedRefactors = new Set([
  'Convert export',
  'Convert import',
  'Convert parameters to destructured object',
  'Convert to optional chain expression',
  'Convert to template string',
  'Move to a new file',
  'Move to file',
]);

/** Leaves out suggestions to convert a script into syntax that Rhino lacks. */
export function rhinoSuggestions<T extends { code: number }>(
  diagnostics: readonly T[],
): T[] {
  return diagnostics.filter(
    diagnostic => !unsupportedSuggestions.has(diagnostic.code),
  );
}

/** Leaves out refactorings that write syntax Rhino lacks. */
export function rhinoRefactors<T extends { name: string }>(
  refactors: readonly T[],
): T[] {
  return refactors.filter(refactor => !unsupportedRefactors.has(refactor.name));
}

/**
 * Leaves out syntax errors once the first one is E4X or for each…in, which
 * Rhino runs; the linter reports that it cannot check such a script.
 */
export function rhinoSyntaxDiagnostics<
  T extends { start?: number; file?: { text: string } },
>(diagnostics: readonly T[]): T[] {
  const [first] = [...diagnostics].sort(
    (a, b) => (a.start ?? 0) - (b.start ?? 0),
  );
  return first?.file && rhinoOnlySyntax(first.file.text, first.start ?? 0)
    ? []
    : [...diagnostics];
}

/** Where a flow variable comes from, and what completions show of it. */
type Origin = {
  /** The policy or script of the bundle that sets the variable. */
  source?: string;
  location?: Location;
  /** Whether the name is the start of names, such as `request.header.`. */
  prefix?: boolean;
};

/** A flow variable with its documentation and definitions. */
type Variable = {
  docs: string[];
  writable: boolean;
  locations: Location[];
  sources: string[];
  prefix: boolean;
};

/** Flow variables with their documentation and definitions. */
class Variables {
  readonly entries = new Map<string, Variable>();

  add(name: string, docs: string, origin: Origin = {}): void {
    if (!name || /[\s'"\\]/.test(name)) return;
    const prefix = origin.prefix === true;
    let variable = this.entries.get(name);
    if (!variable) {
      variable = {
        docs: [],
        writable: !isReadOnlyVariable(name),
        locations: [],
        sources: [],
        prefix,
      };
      this.entries.set(name, variable);
    }
    // A name that is also complete on its own is no prefix
    variable.prefix &&= prefix;
    if (docs && !variable.docs.includes(docs)) variable.docs.push(docs);
    if (origin.location) variable.locations.push(origin.location);
    if (origin.source && !variable.sources.includes(origin.source)) {
      variable.sources.push(origin.source);
    }
  }

  /**
   * Adds a documented name. Placeholders that the bundle does not resolve,
   * such as `{header_name}`, leave the text before them as a completion.
   */
  addPattern(
    pattern: string,
    entry: Entry,
    note?: string,
    origin: Origin = {},
  ): void {
    const index = pattern.search(placeholder);
    if (index < 0) {
      this.add(pattern, describe(entry, note), origin);
    } else if (index > 0) {
      this.add(
        pattern.slice(0, index),
        describe(
          { ...entry, description: `\`${pattern}\`: ${entry.description}` },
          note,
        ),
        { ...origin, prefix: true },
      );
    }
  }
}

/** Documents a flow variable for completion details and hovers. */
function describe(entry: Entry, note?: string): string {
  const permission =
    entry.readOnly === true
      ? 'read-only'
      : entry.readOnly === false
        ? 'read/write'
        : undefined;
  const facts = [
    entry.fault ? 'fault variable' : undefined,
    entry.type,
    permission,
    entry.scope ? `from ${entry.scope}` : undefined,
  ].filter(Boolean);
  return [
    entry.description,
    note,
    facts.length ? `*${facts.join(', ')}*` : undefined,
    `[Apigee reference](${entry.source})`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** Declares variable names for `getVariable()` and `setVariable()`. */
function variablesDeclaration(variables: Variables): string {
  const all: string[] = [];
  const writable: string[] = [];
  for (const [name, variable] of variables.entries) {
    const member = `  ${JSON.stringify(name)}: unknown;`;
    all.push(member);
    if (variable.writable) writable.push(member);
  }
  return [
    'interface ApigeeVariables {',
    ...all,
    '}',
    'interface ApigeeWritableVariables {',
    ...writable,
    '}',
    '',
  ].join('\n');
}

let coreVariables: Variables | undefined;

/** The documented variables that need no names from the bundle. */
function core(): Variables {
  if (coreVariables) return coreVariables;
  coreVariables = new Variables();
  for (const entry of documented.variables) {
    if (!entry.name.includes('{policy_name}')) {
      coreVariables.addPattern(entry.name, entry);
    }
  }
  return coreVariables;
}

/**
 * Whether a documented `{policy_name}` pattern applies to a policy type:
 * `ratelimit.{policy_name}.used.count` to Quota, while patterns without a
 * policy prefix apply to all policies.
 */
function appliesTo(pattern: string, kind: string): boolean {
  const before = pattern
    .slice(0, pattern.indexOf('.{policy_name}'))
    .toLowerCase();
  if (!policyPrefixSet.has(before)) return true;
  return (
    Object.hasOwn(prefixesByPolicy, kind) ? prefixesByPolicy[kind] : []
  ).some(prefix => prefix.toLowerCase() === before);
}

const childrenNamed = (node: XmlNode, name: string) =>
  node.children.filter(child => child.name === name);

const descendantsNamed = (node: XmlNode, name: string): XmlNode[] =>
  node.children.flatMap(child => [
    ...(child.name === name ? [child] : []),
    ...descendantsNamed(child, name),
  ]);

const attributeOf = (node: XmlNode, name: string) =>
  node.attributes.find(attribute => attribute.name === name);

/** Variables that a policy's configuration names, such as AssignVariable. */
function configuredVariables(
  kind: string,
  root: XmlNode,
): Array<{ name: string; start: number; end: number }> {
  const found: Array<{ name: string; start: number; end: number }> = [];
  const fromText = (text: XmlText | undefined, name = text?.value) => {
    if (text && name) found.push({ name, start: text.start, end: text.end });
  };
  const fromAttribute = (node: XmlNode, attributeName: string, prefix = '') => {
    const attribute = attributeOf(node, attributeName);
    if (attribute?.value) {
      found.push({
        name: prefix + attribute.value,
        start: attribute.valueStart ?? attribute.start,
        end: attribute.valueEnd ?? attribute.end,
      });
    }
  };
  switch (kind) {
    case 'AssignMessage':
      for (const assign of childrenNamed(root, 'AssignVariable')) {
        for (const name of childrenNamed(assign, 'Name')) fromText(name.text);
      }
      for (const assignTo of childrenNamed(root, 'AssignTo')) {
        fromText(assignTo.text);
      }
      break;
    case 'ExtractVariables': {
      const prefixText = childrenNamed(root, 'VariablePrefix')[0]?.text?.value;
      const prefix = prefixText ? `${prefixText}.` : '';
      for (const variable of descendantsNamed(root, 'Variable')) {
        fromAttribute(variable, 'name', prefix);
      }
      for (const pattern of descendantsNamed(root, 'Pattern')) {
        for (const match of pattern.text?.value.matchAll(/\{([^{}]+)\}/g) ??
          []) {
          fromText(pattern.text, prefix + match[1]);
        }
      }
      break;
    }
    case 'KeyValueMapOperations':
      for (const get of descendantsNamed(root, 'Get')) {
        fromAttribute(get, 'assignTo');
      }
      break;
    case 'LookupCache':
      for (const assignTo of childrenNamed(root, 'AssignTo')) {
        fromText(assignTo.text);
      }
      break;
    case 'ServiceCallout':
      for (const response of childrenNamed(root, 'Response')) {
        fromText(response.text);
      }
      break;
    case 'JSONToXML':
    case 'XMLToJSON':
      for (const output of childrenNamed(root, 'OutputVariable')) {
        fromText(output.text);
      }
      break;
  }
  return found;
}

/** A policy file of the bundle with its type and name. */
type Policy = PolicyFile & { kind: string; name: string; nameSpan?: Location };

/** A script of the bundle with the variables it sets. */
type BundleScript = {
  file: string;
  sets: Array<{ name: string; start: number }>;
};

/** The policies and scripts of a bundle, and what completions derive from them. */
type Bundle = {
  root: string;
  checked: number;
  stamp: string;
  policies: Policy[];
  scripts: BundleScript[];
  variables: Variables;
  /** Virtual file with the bundle's variables. */
  declaration: string;
};

/** A property of the policies that run a script. */
type Property = { docs: string[]; locations: Location[] };

/** Ranges of the per-script declaration that belong to a property. */
type Member = { name: string; start: number; end: number };

/**
 * A TypeScript language service for one script: Apigee's object model,
 * the bundle's flow variables, the properties of the policies that run the
 * script, and the other scripts of those policies.
 */
export class ScriptProgram {
  readonly service: ts.LanguageService;
  bundle!: Bundle;
  policies: ScriptPolicy[] = [];
  roots: string[] = [];
  properties = new Map<string, Property>();
  members: Member[] = [];
  /** Virtual file with the properties of the policies that run the script. */
  readonly declaration: string;
  letUnsupported = false;

  constructor(
    readonly file: string,
    private readonly services: ScriptServices,
  ) {
    const { typescript } = services;
    this.declaration = normalize(
      path.join(
        path.dirname(file),
        '.apigee-tools',
        `${path.basename(file)}.properties.d.ts`,
      ),
    );
    const options: ts.CompilerOptions = {
      allowJs: true,
      checkJs: false,
      lib: [path.basename(services.libFile)],
      noEmit: true,
      noResolve: true,
      types: [],
      target: typescript.ScriptTarget.ES2015,
      allowNonTsExtensions: true,
    };
    const host: ts.LanguageServiceHost = {
      getCompilationSettings: () => options,
      getScriptFileNames: () => this.roots,
      getScriptVersion: name => services.version(name),
      getScriptSnapshot: name => services.snapshot(name),
      getCurrentDirectory: () => path.dirname(file),
      getDefaultLibFileName: () => services.libFile,
      fileExists: name => services.exists(name),
      readFile: name => services.text(name),
      useCaseSensitiveFileNames: () => typescript.sys.useCaseSensitiveFileNames,
    };
    this.service = typescript.createLanguageService(host, services.registry);
  }

  /** Brings the script's files and declarations up to date with the bundle. */
  update(bundle: Bundle): void {
    this.bundle = bundle;
    const policyFiles = bundle.policies;
    this.policies = policiesRunning(this.file, policyFiles);
    const target = this.file.toLowerCase();
    const libraries = [
      ...new Set(
        this.policies
          .flatMap(policy => policy.scripts)
          .map(normalize)
          .filter(script => script.toLowerCase() !== target),
      ),
    ].filter(script => this.services.exists(script));
    this.letUnsupported =
      failingVersions(
        'let',
        this.policies.map(policy => ({
          version: policy.version,
          policy: policy.name,
        })),
      ).length > 0;

    this.properties = new Map();
    for (const policy of this.policies) {
      const root = policyFiles.find(item => item.file === policy.file)?.root;
      for (const properties of root ? childrenNamed(root, 'Properties') : []) {
        for (const property of childrenNamed(properties, 'Property')) {
          const attribute = attributeOf(property, 'name');
          if (!attribute?.value) continue;
          const entry = this.properties.get(attribute.value) ?? {
            docs: [],
            locations: [],
          };
          const value = (property.text?.value ?? '').replace(/\s+/g, ' ');
          entry.docs.push(
            `\`${value.length > 120 ? `${value.slice(0, 117)}...` : value}\` in ${policy.name}`,
          );
          entry.locations.push({
            file: policy.file,
            start: attribute.valueStart ?? attribute.start,
            length:
              (attribute.valueEnd ?? attribute.end) -
              (attribute.valueStart ?? attribute.start),
          });
          this.properties.set(attribute.value, entry);
        }
      }
    }
    const lines = ['interface ApigeeProperties {'];
    let offset = lines.join('\n').length + 1;
    this.members = [];
    for (const [name, property] of this.properties) {
      const member = `  /** ${jsDoc(property.docs.join('; '))} */\n  readonly ${JSON.stringify(name)}: ApigeeValueList;`;
      this.members.push({ name, start: offset, end: offset + member.length });
      lines.push(member);
      offset += member.length + 1;
    }
    lines.push('}', '');
    this.services.setVirtual(this.declaration, lines.join('\n'));

    this.roots = [
      this.services.declarationsFile,
      this.services.coreFile,
      bundle.declaration,
      this.declaration,
      ...libraries,
      normalize(this.file),
    ];
  }

  /** The documentation of a flow variable that completions offer. */
  variableDocs(name: string): string | undefined {
    const docs = [
      ...(this.bundle.variables.entries.get(name)?.docs ?? []),
      ...(core().entries.get(name)?.docs ?? []),
    ];
    return docs.length ? [...new Set(docs)].join('\n\n---\n\n') : undefined;
  }

  /**
   * How completions show a flow variable: whether it starts other names, and
   * a short note of whether it is read-only and what sets it in the bundle.
   */
  variableLabel(
    name: string,
  ): { prefix: boolean; description?: string } | undefined {
    const variable =
      this.bundle.variables.entries.get(name) ?? core().entries.get(name);
    if (!variable) return undefined;
    const sources = this.bundle.variables.entries.get(name)?.sources ?? [];
    const shown =
      sources.length > maximumSources
        ? `${sources.slice(0, maximumSources).join(', ')}, …`
        : sources.join(', ');
    const description = [variable.writable ? '' : 'read-only', shown]
      .filter(Boolean)
      .join(' · ');
    return { prefix: variable.prefix, description: description || undefined };
  }

  /** Where a flow variable is set in the bundle, for Go to Definition. */
  variableLocations(name: string): Location[] {
    return this.bundle.variables.entries.get(name)?.locations ?? [];
  }

  /** Maps a range of a virtual declaration to the files it comes from. */
  locationsOf(file: string, start: number): Location[] {
    if (file !== this.declaration) return [];
    const member = this.members.find(
      item => start >= item.start && start < item.end,
    );
    return member ? (this.properties.get(member.name)?.locations ?? []) : [];
  }
}

/** The flow variable name that a string argument of a variable method holds. */
function variableArgumentAt(
  typescript: TypeScript,
  sourceFile: ts.SourceFile,
  position: number,
): ts.StringLiteralLike | undefined {
  let found: ts.StringLiteralLike | undefined;
  const visit = (node: ts.Node): void => {
    if (found || position < node.pos || position > node.end) return;
    if (
      typescript.isStringLiteralLike(node) &&
      position > node.getStart(sourceFile) &&
      position < node.end
    ) {
      found = node;
      return;
    }
    typescript.forEachChild(node, visit);
  };
  visit(sourceFile);
  const call = found?.parent;
  if (
    !found ||
    !call ||
    !typescript.isCallExpression(call) ||
    call.arguments[0] !== found ||
    !typescript.isPropertyAccessExpression(call.expression) ||
    !variableMethods.test(call.expression.name.text)
  ) {
    return undefined;
  }
  return found;
}

/**
 * The language features of scripts in bundles, with a language service per
 * script whose results only point to files on disk.
 */
export class ScriptServices {
  readonly registry: ts.DocumentRegistry;
  readonly libFile: string;
  readonly declarationsFile: string;
  readonly coreFile: string;
  private readonly programs = new Map<string, ScriptProgram>();
  private readonly bundles = new Map<string, Bundle>();
  private readonly virtual = new Map<
    string,
    { text: string; version: number }
  >();
  private readonly disk = new Map<
    string,
    { stamp: string; snapshot: ts.IScriptSnapshot }
  >();

  constructor(
    readonly typescript: TypeScript,
    private readonly documents: Documents,
    dataDirectory: string,
  ) {
    this.registry = typescript.createDocumentRegistry(
      typescript.sys.useCaseSensitiveFileNames,
    );
    this.libFile = normalize(
      path.join(
        path.dirname(typescript.getDefaultLibFilePath({})),
        'lib.es5.d.ts',
      ),
    );
    this.declarationsFile = normalize(path.join(dataDirectory, 'apigee.d.ts'));
    this.coreFile = normalize(
      path.join(dataDirectory, '.apigee-tools', 'flow-variables.d.ts'),
    );
    this.setVirtual(this.coreFile, variablesDeclaration(core()));
  }

  /** Returns the up-to-date language service of a script in a bundle. */
  program(file: string): ScriptProgram | undefined {
    const root = isBundleScript(file) ? findBundleRoot(file) : undefined;
    if (!root) return undefined;
    const key = normalize(file);
    let program = this.programs.get(key);
    if (program) {
      this.programs.delete(key);
    } else {
      program = new ScriptProgram(key, this);
    }
    this.programs.set(key, program);
    for (const [oldest, stale] of this.programs) {
      if (this.programs.size <= maximumPrograms) break;
      stale.service.dispose();
      this.programs.delete(oldest);
    }
    program.update(this.bundle(normalize(root)));
    return program;
  }

  setVirtual(file: string, text: string): void {
    const current = this.virtual.get(file);
    if (current?.text === text) return;
    this.virtual.set(file, { text, version: (current?.version ?? 0) + 1 });
  }

  isVirtual(file: string): boolean {
    return this.virtual.has(normalize(file));
  }

  /** Whether a file declares Apigee's or Rhino's names rather than scripts. */
  isDeclaration(file: string): boolean {
    const name = normalize(file);
    return (
      this.isVirtual(name) ||
      name === this.declarationsFile ||
      name === this.libFile
    );
  }

  exists(file: string): boolean {
    return (
      this.isVirtual(file) ||
      this.documents(file) !== undefined ||
      this.typescript.sys.fileExists(file)
    );
  }

  version(file: string): string {
    const virtual = this.virtual.get(normalize(file));
    if (virtual) return `virtual-${virtual.version}`;
    return this.documents(file)?.version ?? this.fromDisk(file)?.stamp ?? '';
  }

  snapshot(file: string): ts.IScriptSnapshot | undefined {
    const virtual = this.virtual.get(normalize(file));
    if (virtual) return this.typescript.ScriptSnapshot.fromString(virtual.text);
    return this.documents(file)?.snapshot ?? this.fromDisk(file)?.snapshot;
  }

  text(file: string): string | undefined {
    const snapshot = this.snapshot(file);
    return snapshot?.getText(0, snapshot.getLength());
  }

  /** Reads a file from disk unless it is unchanged since the last read. */
  private fromDisk(
    file: string,
  ): { stamp: string; snapshot: ts.IScriptSnapshot } | undefined {
    let stats: fs.Stats;
    try {
      stats = fs.statSync(file);
    } catch {
      this.disk.delete(file);
      return undefined;
    }
    const stamp = `disk-${stats.mtimeMs}-${stats.size}`;
    const cached = this.disk.get(file);
    if (cached?.stamp === stamp) return cached;
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
    const entry = {
      stamp,
      snapshot: this.typescript.ScriptSnapshot.fromString(text),
    };
    this.disk.set(file, entry);
    return entry;
  }

  private list(directory: string, extension: string): string[] {
    try {
      return fs
        .readdirSync(directory)
        .filter(entry => entry.toLowerCase().endsWith(extension))
        .sort()
        .map(entry => normalize(path.join(directory, entry)));
    } catch {
      return [];
    }
  }

  /** Reads the bundle's policies and scripts again once they may have changed. */
  private bundle(root: string): Bundle {
    const cached = this.bundles.get(root);
    const now = Date.now();
    if (cached && now - cached.checked < bundleLifetime) return cached;
    const policyFiles = this.list(path.join(root, 'policies'), '.xml');
    const scriptFiles = this.list(path.join(root, 'resources', 'jsc'), '.js');
    const stamp = [...policyFiles, ...scriptFiles]
      .map(file => `${file}@${this.version(file)}`)
      .join('|');
    if (cached && cached.stamp === stamp) {
      cached.checked = now;
      return cached;
    }

    const policies: Policy[] = [];
    for (const file of policyFiles) {
      let root: XmlNode | undefined;
      try {
        root = parseXml(this.text(file) ?? '').root;
      } catch {
        root = undefined;
      }
      if (!root) continue;
      const nameAttribute = attributeOf(root, 'name');
      policies.push({
        file,
        root,
        kind: root.name,
        name: nameAttribute?.value ?? path.basename(file, '.xml'),
        nameSpan:
          nameAttribute?.valueStart !== undefined
            ? {
                file,
                start: nameAttribute.valueStart,
                length:
                  (nameAttribute.valueEnd ?? nameAttribute.valueStart) -
                  nameAttribute.valueStart,
              }
            : undefined,
      });
    }
    const scripts: BundleScript[] = scriptFiles.map(file => ({
      file,
      sets: [...(this.text(file) ?? '').matchAll(setVariableCalls)].map(
        match => ({
          name: match[2],
          start: match.index + match[0].indexOf(match[1]) + 1,
        }),
      ),
    }));

    const variables = new Variables();
    for (const policy of policies) {
      const label = `${policy.kind} policy ${policy.name}`;
      for (const entry of documented.variables) {
        if (
          entry.name.includes('{policy_name}') &&
          appliesTo(entry.name, policy.kind)
        ) {
          variables.addPattern(
            entry.name.replaceAll('{policy_name}', policy.name),
            entry,
            `Set by the ${label}.`,
            { source: policy.name, location: policy.nameSpan },
          );
        }
      }
      const response =
        childrenNamed(policy.root!, 'Response')[0]?.text?.value ??
        'calloutResponse';
      const requestVariable = childrenNamed(policy.root!, 'Request')
        .map(request => attributeOf(request, 'variable')?.value)
        .find(Boolean);
      for (const entry of Object.hasOwn(documented.policies, policy.kind)
        ? documented.policies[policy.kind]
        : []) {
        if (entry.name.includes('{myRequest}') && !requestVariable) continue;
        const name = entry.name
          .replaceAll('{policy_name}', policy.name)
          .replaceAll('{calloutResponse}', response)
          .replaceAll('{myRequest}', requestVariable ?? '');
        const specific = entry.name.includes('{policy_name}');
        variables.addPattern(
          name,
          entry,
          specific ? `Set by the ${label}.` : `Set by ${policy.kind} policies.`,
          {
            source: policy.name,
            location: specific ? policy.nameSpan : undefined,
          },
        );
      }
      for (const variable of configuredVariables(policy.kind, policy.root!)) {
        variables.add(variable.name, `Set by the ${label}.`, {
          source: policy.name,
          location: {
            file: policy.file,
            start: variable.start,
            length: variable.end - variable.start,
          },
        });
      }
    }
    for (const script of scripts) {
      for (const set of script.sets) {
        variables.add(
          set.name,
          `Set by the script ${path.basename(script.file)}.`,
          {
            source: path.basename(script.file),
            location: {
              file: script.file,
              start: set.start,
              length: set.name.length,
            },
          },
        );
      }
    }
    const declaration = normalize(
      path.join(root, 'resources', 'jsc', '.apigee-tools', 'variables.d.ts'),
    );
    this.setVirtual(declaration, variablesDeclaration(variables));
    const bundle: Bundle = {
      root,
      checked: now,
      stamp,
      policies,
      scripts,
      variables,
      declaration,
    };
    this.bundles.set(root, bundle);
    return bundle;
  }

  // Language service features of scripts

  getCompletionsAtPosition(
    program: ScriptProgram,
    ...args: Parameters<ts.LanguageService['getCompletionsAtPosition']>
  ): ts.WithMetadata<ts.CompletionInfo> | undefined {
    const result = program.service.getCompletionsAtPosition(...args);
    if (!result) return result;
    const kinds = this.typescript.ScriptElementKind;
    if (result.isMemberCompletion) {
      // JavaScript lists the script's words as guesses, even for known types
      const members = result.entries.filter(
        entry => entry.kind !== kinds.warning,
      );
      return members.length ? { ...result, entries: members } : result;
    }
    const entries: ts.CompletionEntry[] = [];
    for (const entry of result.entries) {
      const declared = entry.kindModifiers?.split(',').includes('declare');
      // Outside members, the scope has all names: words are property names
      if (entry.kind === kinds.warning) continue;
      if (entry.kind === kinds.keyword) {
        if (
          hiddenKeywords.has(entry.name) ||
          (entry.name === 'let' && program.letUnsupported)
        ) {
          continue;
        }
      } else if (
        hiddenGlobals.has(entry.name) &&
        (entry.name === 'globalThis' || declared)
      ) {
        continue;
      }
      entries.push(this.labelEntry(program, entry, declared === true));
    }
    return { ...result, entries };
  }

  /**
   * Gives completions the icon and note of what they are: classes and
   * modules for built-ins, Apigee for its objects, and for flow variables
   * a module for the start of names and what sets them.
   */
  private labelEntry(
    program: ScriptProgram,
    entry: ts.CompletionEntry,
    declared: boolean,
  ): ts.CompletionEntry {
    const kinds = this.typescript.ScriptElementKind;
    if (entry.kind === kinds.string) {
      const label = program.variableLabel(entry.name);
      if (!label) return entry;
      return {
        ...entry,
        ...(label.prefix
          ? { kind: kinds.moduleElement, commitCharacters: [] }
          : {}),
        ...(label.description
          ? { labelDetails: { description: label.description } }
          : {}),
      };
    }
    if (!declared || entry.kind !== kinds.variableElement) {
      return declared && apigeeGlobals.has(entry.name)
        ? { ...entry, labelDetails: { description: 'Apigee' } }
        : entry;
    }
    const kind = constructors.has(entry.name)
      ? kinds.classElement
      : namespaces.has(entry.name)
        ? kinds.moduleElement
        : entry.kind;
    return {
      ...entry,
      kind,
      ...(apigeeGlobals.has(entry.name)
        ? { labelDetails: { description: 'Apigee' } }
        : {}),
    };
  }

  getCompletionEntryDetails(
    program: ScriptProgram,
    ...args: Parameters<ts.LanguageService['getCompletionEntryDetails']>
  ): ts.CompletionEntryDetails | undefined {
    const details = program.service.getCompletionEntryDetails(...args);
    const [fileName, position, entryName] = args;
    if (!details || details.kind !== this.typescript.ScriptElementKind.string) {
      return details;
    }
    const sourceFile = program.service.getProgram()?.getSourceFile(fileName);
    const docs =
      sourceFile && variableArgumentAt(this.typescript, sourceFile, position)
        ? program.variableDocs(entryName)
        : undefined;
    return docs
      ? { ...details, documentation: [{ kind: 'text', text: docs }] }
      : details;
  }

  getQuickInfoAtPosition(
    program: ScriptProgram,
    fileName: string,
    position: number,
    ...rest: unknown[]
  ): ts.QuickInfo | undefined {
    const variable = this.variableAt(program, fileName, position);
    if (variable) {
      const docs = program.variableDocs(variable.text);
      if (docs) {
        return {
          kind: this.typescript.ScriptElementKind.string,
          kindModifiers: '',
          textSpan: {
            start: variable.getStart() + 1,
            length: variable.text.length,
          },
          displayParts: [
            { kind: 'stringLiteral', text: JSON.stringify(variable.text) },
          ],
          documentation: [{ kind: 'text', text: docs }],
        };
      }
    }
    return (
      program.service.getQuickInfoAtPosition as (
        ...args: unknown[]
      ) => ts.QuickInfo | undefined
    )(fileName, position, ...rest);
  }

  getDefinitionAndBoundSpan(
    program: ScriptProgram,
    fileName: string,
    position: number,
  ): ts.DefinitionInfoAndBoundSpan | undefined {
    const variable = this.variableAt(program, fileName, position);
    if (variable) {
      const locations = program.variableLocations(variable.text);
      if (!locations.length) return undefined;
      return {
        textSpan: {
          start: variable.getStart() + 1,
          length: variable.text.length,
        },
        definitions: locations.map(location =>
          this.definition(location, variable.text),
        ),
      };
    }
    const result = program.service.getDefinitionAndBoundSpan(
      fileName,
      position,
    );
    return (
      result && {
        ...result,
        definitions: this.onDisk(program, result.definitions),
      }
    );
  }

  getDefinitionAtPosition(
    program: ScriptProgram,
    fileName: string,
    position: number,
  ): readonly ts.DefinitionInfo[] | undefined {
    return this.getDefinitionAndBoundSpan(program, fileName, position)
      ?.definitions;
  }

  getTypeDefinitionAtPosition(
    program: ScriptProgram,
    fileName: string,
    position: number,
  ): readonly ts.DefinitionInfo[] | undefined {
    return this.onDisk(
      program,
      program.service.getTypeDefinitionAtPosition(fileName, position),
    );
  }

  getReferencesAtPosition(
    program: ScriptProgram,
    fileName: string,
    position: number,
  ): ts.ReferenceEntry[] | undefined {
    return this.onDisk(
      program,
      program.service.getReferencesAtPosition(fileName, position),
    );
  }

  findReferences(
    program: ScriptProgram,
    fileName: string,
    position: number,
  ): ts.ReferencedSymbol[] | undefined {
    return program.service
      .findReferences(fileName, position)
      ?.flatMap(symbol => {
        const [definition] = this.onDisk(program, [symbol.definition]) ?? [];
        return definition
          ? [
              {
                definition,
                references: this.onDisk(program, symbol.references) ?? [],
              },
            ]
          : [];
      });
  }

  getRenameInfo(
    program: ScriptProgram,
    fileName: string,
    position: number,
    ...rest: unknown[]
  ): ts.RenameInfo {
    const definitions =
      program.service.getDefinitionAtPosition(fileName, position) ?? [];
    if (
      definitions.some(definition => this.isDeclaration(definition.fileName))
    ) {
      return {
        canRename: false,
        localizedErrorMessage:
          'Apigee or Rhino provides this name, so it cannot be renamed.',
      };
    }
    return (
      program.service.getRenameInfo as (...args: unknown[]) => ts.RenameInfo
    )(fileName, position, ...rest);
  }

  findRenameLocations(
    program: ScriptProgram,
    ...args: Parameters<ts.LanguageService['findRenameLocations']>
  ): readonly ts.RenameLocation[] | undefined {
    return (
      program.service.findRenameLocations as (
        ...rest: unknown[]
      ) => readonly ts.RenameLocation[] | undefined
    )(...args)?.filter(location => !this.isDeclaration(location.fileName));
  }

  getDocumentHighlights(
    program: ScriptProgram,
    ...args: Parameters<ts.LanguageService['getDocumentHighlights']>
  ): ts.DocumentHighlights[] | undefined {
    return program.service
      .getDocumentHighlights(...args)
      ?.filter(highlights => !this.isVirtual(highlights.fileName));
  }

  /** The string argument of `context.getVariable()` and its siblings at a position. */
  private variableAt(
    program: ScriptProgram,
    fileName: string,
    position: number,
  ): ts.StringLiteralLike | undefined {
    const sourceFile = program.service.getProgram()?.getSourceFile(fileName);
    return (
      sourceFile && variableArgumentAt(this.typescript, sourceFile, position)
    );
  }

  private definition(location: Location, name: string): ts.DefinitionInfo {
    return {
      fileName: location.file,
      textSpan: { start: location.start, length: location.length },
      kind: this.typescript.ScriptElementKind.string,
      name,
      containerKind: this.typescript.ScriptElementKind.unknown,
      containerName: '',
    };
  }

  /**
   * Replaces results in virtual declarations by the policy files they come
   * from, or drops them; clients can only open files on disk.
   */
  private onDisk<T extends { fileName: string; textSpan: ts.TextSpan }>(
    program: ScriptProgram,
    items: readonly T[] | undefined,
  ): T[] | undefined {
    return items?.flatMap(item => {
      if (!this.isVirtual(item.fileName)) return [item];
      return program
        .locationsOf(item.fileName, item.textSpan.start)
        .map(location => ({
          ...item,
          fileName: location.file,
          textSpan: { start: location.start, length: location.length },
          contextSpan: undefined,
        }));
    });
  }
}
