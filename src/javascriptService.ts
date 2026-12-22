import fs from 'node:fs';
import path from 'node:path';
import type * as ts from 'typescript6';
import flowVariables from '../data/javascript/flow-variables.json';
import policyVariables from '../data/policy-variables.json';
import { findBundleRoot } from './bundle';
import {
  isBundleScript,
  javascriptPolicy,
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
import { policyTypeName } from './policyNames';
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
/** How long a bundle's policies and scripts count as current. */
const bundleLifetime = 2000;
/** How many script language services stay in memory. */
const maximumPrograms = 30;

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

const referencePages =
  'https://docs.cloud.google.com/apigee/docs/api-platform/reference/';
const variablesReference = `${referencePages}variables-reference#`;
const objectModel = `${referencePages}javascript-object-model#`;

/** A text of a hover with the page of the Apigee docs that it links. */
type Description = { text: string; link: string };

/** The code of a name in a hover, also for values with backticks. */
function code(text: string): string {
  const longest = Math.max(
    0,
    ...[...text.matchAll(/`+/g)].map(run => run[0].length),
  );
  const fence = '`'.repeat(longest + 1);
  const space = longest > 0 ? ' ' : '';
  return `${fence}${space}${text}${space}${fence}`;
}

const docsLink = (link: string) => `[Apigee Docs ↗](${link})`;

/** Writes descriptions for a hover, each link once below its texts. */
function render(descriptions: readonly Description[]): string {
  const texts = new Map<string, Set<string>>();
  for (const { text, link } of descriptions) {
    texts.set(link, (texts.get(link) ?? new Set()).add(text));
  }
  return [...texts]
    .flatMap(([link, lines]) => [...lines, docsLink(link)])
    .join('\n\n');
}

/** Names a policy with its type as the Apigee docs spell it. */
const policyLabel = (policy: { kind: string; name: string }) =>
  `${code(policyTypeName(policy.kind))} policy ${code(policy.name)}`;

/** Where a flow variable comes from, and what completions show of it. */
type Origin = {
  /** What the Apigee reference says about the variable. */
  documented?: Description;
  /** Which policy or script of the bundle sets the variable. */
  setter?: Description;
  /** The data type that the Apigee reference gives. */
  type?: string;
  location?: Location;
  /** Whether the name is the start of names, such as `request.header.`. */
  prefix?: boolean;
};

/** A flow variable with its documentation and definitions. */
type Variable = {
  documented: Description[];
  setters: Description[];
  writable: boolean;
  locations: Location[];
  type?: string;
  prefix: boolean;
};

/** Flow variables with their documentation and definitions. */
class Variables {
  readonly entries = new Map<string, Variable>();

  add(name: string, origin: Origin): void {
    if (!name || /[\s'"\\]/.test(name)) return;
    const prefix = origin.prefix === true;
    let variable = this.entries.get(name);
    if (!variable) {
      variable = {
        documented: [],
        setters: [],
        writable: !isReadOnlyVariable(name),
        locations: [],
        prefix,
      };
      this.entries.set(name, variable);
    }
    // A name that is also complete on its own is no prefix
    variable.prefix &&= prefix;
    const { documented, setter } = origin;
    if (
      documented &&
      !variable.documented.some(known => known.text === documented.text)
    ) {
      variable.documented.push(documented);
    }
    if (setter) variable.setters.push(setter);
    if (origin.location) variable.locations.push(origin.location);
    variable.type ??= origin.type;
  }

  /**
   * Adds a documented name. Placeholders that the bundle does not resolve,
   * such as `{header_name}`, leave the text before them as a completion,
   * which describes the shortest name that starts with it.
   */
  addPattern(pattern: string, entry: Entry, location?: Location): void {
    const index = pattern.search(placeholder);
    if (index < 0) {
      this.add(pattern, {
        documented: { text: entry.description, link: entry.source },
        type: entry.type,
        location,
      });
      return;
    }
    const start = pattern.slice(0, index);
    // Longer patterns, such as `….values`, have types of their own
    const direct = pattern.slice(index).replace(placeholder, '') === '';
    const known = this.entries.get(start)?.documented ?? [];
    const text = `${code(pattern)}: ${entry.description}`;
    if (direct) known.length = 0;
    this.add(start, {
      documented:
        direct || !known.length ? { text, link: entry.source } : undefined,
      type: direct ? entry.type : undefined,
      location,
      prefix: true,
    });
  }
}

/** A name of Apigee's object model with the interface that declares it. */
type Member = { container: string; name: string };

/** Sections of the object model's page by interface, or by variable name. */
const objectSections: Record<string, string> = {
  ApigeeContext: 'contextobjectreference-contextobjectmethods',
  ApigeeCrypto: 'cryptoobjectreference',
  ApigeeExchange: 'httpclient.get',
  ApigeeHash: 'cryptoobjectreference',
  ApigeeHttpClient:
    'makingjavascriptcalloutswithhttpclient-httpclientreference',
  ApigeeMessageContent: 'context.request-child-object-properties',
  ApigeeRequestMessage: 'context.request-child-object-properties',
  ApigeeResponseMessage: 'context.response-object-properties',
  ApigeeStatus: 'context.response-object-properties',
  ApigeeValueList: 'context.request-child-object-properties',
  ApigeeWsSecRsaSignOptions: 'cryptoobjectreference-cryptowsSecRsaSign',
  ApigeeWsSecRsaValidateOptions: 'cryptoobjectreference-cryptowsSecRsaValidate',
  Request: 'makingjavascriptcalloutswithhttpclient-abouthttpclient',
  context: 'aboutthejavascriptobjectmodel-thecontextobject',
  crypto: 'crypto-object-reference',
  httpClient: 'makingjavascriptcalloutswithhttpclient-abouthttpclient',
  print: 'print-function',
  properties: 'properties-object',
  request: 'request-response-objects',
  response: 'request-response-objects',
};

/** Sections of single members that differ from those of their interface. */
const memberSections: Record<string, string> = {
  'ApigeeContext.flow': 'contextobjectreference-contextobjectproperties',
  'ApigeeContext.proxyRequest': 'contextobjectreference-contextobjectchildren',
  'ApigeeContext.proxyResponse': 'contextobjectreference-contextobjectchildren',
  'ApigeeContext.session': 'contextobjectreference-contextobjectproperties',
  'ApigeeContext.targetRequest': 'contextobjectreference-contextobjectchildren',
  'ApigeeContext.targetResponse':
    'contextobjectreference-contextobjectchildren',
  'ApigeeCrypto.dateFormat': 'cryptoobjectreference-cryptodatetimesupport',
  'ApigeeCrypto.wsSecRsaSign': 'cryptoobjectreference-cryptowsSecRsaSign',
  'ApigeeCrypto.wsSecRsaValidate':
    'cryptoobjectreference-cryptowsSecRsaValidate',
  'ApigeeHttpClient.get': 'httpclient.get',
};

/** The section that documents a name of the object model, if any. */
function objectSection({ container, name }: Member): string | undefined {
  const member = `${container}.${name}`;
  if (Object.hasOwn(memberSections, member)) return memberSections[member];
  const owner = container || name;
  return Object.hasOwn(objectSections, owner)
    ? objectSections[owner]
    : undefined;
}

/** Kinds of names whose hover starts with a signature. */
const signatureKinds = new Set(['method', 'function', 'construct']);

/**
 * Shortens the signature of an Apigee method to what a call needs:
 * `getVariable(name: string): any`.
 */
function shortSignature(
  parts: readonly ts.SymbolDisplayPart[],
): ts.SymbolDisplayPart[] {
  const text = parts
    .map(part => part.text)
    .join('')
    .replace(/^\((?:method)\) /, '')
    .replace(/^function /, '')
    .replace(/^Apigee\w+\./, '')
    .replace(/\bApigee(?:Writable)?VariableName\b/g, 'string');
  return [{ kind: 'text', text }];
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

/** A variable that a policy sets, with the docs of the element that names it. */
type ConfiguredVariable = {
  name: string;
  start: number;
  end: number;
  link: string;
};

/** Variables that a policy's configuration names, such as AssignVariable. */
function configuredVariables(
  kind: string,
  root: XmlNode,
): ConfiguredVariable[] {
  const found: ConfiguredVariable[] = [];
  const fromText = (
    page: string,
    text: XmlText | undefined,
    name = text?.value,
  ) => {
    if (text && name) {
      found.push({
        name,
        start: text.start,
        end: text.end,
        link: `${referencePages}policies/${page}`,
      });
    }
  };
  const fromAttribute = (
    page: string,
    node: XmlNode,
    attributeName: string,
    prefix = '',
  ) => {
    const attribute = attributeOf(node, attributeName);
    if (attribute?.value) {
      found.push({
        name: prefix + attribute.value,
        start: attribute.valueStart ?? attribute.start,
        end: attribute.valueEnd ?? attribute.end,
        link: `${referencePages}policies/${page}`,
      });
    }
  };
  switch (kind) {
    case 'AssignMessage':
      for (const assign of childrenNamed(root, 'AssignVariable')) {
        for (const name of childrenNamed(assign, 'Name')) {
          fromText('assign-message-policy#assignvariable', name.text);
        }
      }
      for (const assignTo of childrenNamed(root, 'AssignTo')) {
        fromText('assign-message-policy#assignto', assignTo.text);
      }
      break;
    case 'ExtractVariables': {
      const page = 'extract-variables-policy#variableelement';
      const prefixText = childrenNamed(root, 'VariablePrefix')[0]?.text?.value;
      const prefix = prefixText ? `${prefixText}.` : '';
      for (const variable of descendantsNamed(root, 'Variable')) {
        fromAttribute(page, variable, 'name', prefix);
      }
      for (const pattern of descendantsNamed(root, 'Pattern')) {
        for (const match of pattern.text?.value.matchAll(/\{([^{}]+)\}/g) ??
          []) {
          fromText(page, pattern.text, prefix + match[1]);
        }
      }
      break;
    }
    case 'KeyValueMapOperations':
      for (const get of descendantsNamed(root, 'Get')) {
        fromAttribute(
          'key-value-map-operations-policy#GetElement',
          get,
          'assignTo',
        );
      }
      break;
    case 'LookupCache':
      for (const assignTo of childrenNamed(root, 'AssignTo')) {
        fromText('lookup-cache-policy#LookupCache_AssignTo', assignTo.text);
      }
      break;
    case 'ServiceCallout':
      for (const response of childrenNamed(root, 'Response')) {
        fromText('service-callout-policy#response', response.text);
      }
      break;
    case 'JSONToXML':
      for (const output of childrenNamed(root, 'OutputVariable')) {
        fromText('json-xml-policy#outputvariable', output.text);
      }
      break;
    case 'XMLToJSON':
      for (const output of childrenNamed(root, 'OutputVariable')) {
        fromText('xml-json-policy#outputvariable', output.text);
      }
      break;
  }
  return found;
}

/** OAuthV2 operations by the section that documents their variables. */
const oauthOperations: Record<string, readonly string[]> = {
  'flowvariables-verifyaccesstokenoperation': [
    'VerifyAccessToken',
    'VerifyJWTAccessToken',
  ],
  'flowvariables-generateauthorizationcodeoperation': [
    'GenerateAuthorizationCode',
  ],
  'flowvariables-generateaccesstokenandrefreshaccesstokenoperations': [
    'GenerateAccessToken',
    'GenerateJWTAccessToken',
    'RefreshAccessToken',
    'RefreshJWTAccessToken',
  ],
  'flowvariables-generateaccesstokenimplicitgrant': [
    'GenerateAccessTokenImplicitGrant',
    'GenerateJWTAccessTokenImplicitGrant',
  ],
};

/** GetOAuthV2Info elements by the section that documents their variables. */
const oauthInfoElements: Record<string, string> = {
  'flowvariables-accesstokenvariables': 'AccessToken',
  'flowvariables-authorizationcodevariables': 'AuthorizationCode',
  'flowvariables-clientidvariables': 'ClientId',
  'flowvariables-refreshtokenvariables': 'RefreshToken',
};

/**
 * Whether a policy's configuration lets it set a variable that its type
 * documents: OAuthV2 by its operation, GetOAuthV2Info by what it reads.
 */
function setsDocumented(kind: string, root: XmlNode, entry: Entry): boolean {
  const section = entry.source.slice(entry.source.indexOf('#') + 1);
  if (kind === 'OAuthV2' && Object.hasOwn(oauthOperations, section)) {
    // Without an operation, the grant types decide, which requests name
    const operation = childrenNamed(root, 'Operation')[0]?.text?.value.trim();
    return !operation || oauthOperations[section].includes(operation);
  }
  if (kind === 'GetOAuthV2Info' && Object.hasOwn(oauthInfoElements, section)) {
    return childrenNamed(root, oauthInfoElements[section]).length > 0;
  }
  return true;
}

/** The variable names that a script passes to `context.setVariable()`. */
function variablesSet(
  typescript: TypeScript,
  file: string,
  text: string,
): BundleScript['sets'] {
  if (!text.includes('setVariable')) return [];
  const sourceFile = typescript.createSourceFile(
    file,
    text,
    typescript.ScriptTarget.ES2015,
    false,
    typescript.ScriptKind.JS,
  );
  const sets: BundleScript['sets'] = [];
  const open: ts.Node[] = [sourceFile];
  for (let node = open.pop(); node; node = open.pop()) {
    if (
      typescript.isCallExpression(node) &&
      typescript.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'setVariable' &&
      typescript.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'context'
    ) {
      const [name] = node.arguments;
      if (name && typescript.isStringLiteralLike(name)) {
        sets.push({ name: name.text, start: name.getStart(sourceFile) + 1 });
      }
    }
    typescript.forEachChild(node, child => {
      open.push(child);
    });
  }
  return sets.sort((a, b) => a.start - b.start);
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
type PropertyRange = { name: string; start: number; end: number };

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
  members: PropertyRange[] = [];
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
          const shown =
            value.length > 120 ? `${value.slice(0, 117)}...` : value;
          entry.docs.push(
            `Set to ${shown ? code(shown) : 'an empty value'} by the ${policyLabel({ kind: 'Javascript', name: policy.name })}.`,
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
      const member = `  /** ${jsDoc(render(property.docs.map(text => ({ text, link: `${objectModel}properties-object` }))))} */\n  readonly ${JSON.stringify(name)}: ApigeeValueList;`;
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

  /**
   * The documentation of a flow variable that completions offer: what the
   * reference says, or for other variables what sets them in the bundle.
   */
  variableDocs(name: string): string | undefined {
    const inBundle = this.bundle.variables.entries.get(name);
    const general = core().entries.get(name)?.documented ?? [];
    // Policies repeat variables of the reference, such as fault.name
    const reference = general.filter(({ link }) =>
      link.startsWith(variablesReference),
    );
    const descriptions = [
      reference,
      inBundle?.documented ?? [],
      general,
      inBundle?.setters ?? [],
    ].find(found => found.length > 0);
    return descriptions && render(descriptions);
  }

  /**
   * How completions show a flow variable: whether it starts other names, and
   * the data type that the Apigee reference gives, if any.
   */
  variableLabel(name: string): { prefix: boolean; type?: string } | undefined {
    const documentedVariable = core().entries.get(name);
    const variable =
      this.bundle.variables.entries.get(name) ?? documentedVariable;
    return (
      variable && {
        prefix: variable.prefix,
        type: variable.type ?? documentedVariable?.type,
      }
    );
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
  private readonly sets = new Map<
    string,
    { version: string; sets: BundleScript['sets'] }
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

  /** The root element of an XML file, or nothing if it does not parse. */
  private xmlRoot(file: string): XmlNode | undefined {
    try {
      return parseXml(this.text(file) ?? '').root;
    } catch {
      return undefined;
    }
  }

  /**
   * The policies that can run: those that are enabled and that a flow
   * attaches. In a bundle whose flows have no steps yet, all count.
   */
  private activePolicies(policies: Policy[], flowFiles: string[]): Policy[] {
    const attached = new Set(
      flowFiles.flatMap(file => {
        const root = this.xmlRoot(file);
        return root
          ? descendantsNamed(root, 'Step').flatMap(step =>
              childrenNamed(step, 'Name').map(name => name.text?.value.trim()),
            )
          : [];
      }),
    );
    return policies.filter(
      policy =>
        attributeOf(policy.root!, 'enabled')?.value?.trim().toLowerCase() !==
          'false' &&
        (!attached.size || attached.has(policy.name)),
    );
  }

  /** The variables that a script sets, read again when the script changes. */
  private scriptSets(file: string): BundleScript['sets'] {
    const version = this.version(file);
    const cached = this.sets.get(file);
    if (cached?.version === version) return cached.sets;
    const sets = variablesSet(this.typescript, file, this.text(file) ?? '');
    this.sets.set(file, { version, sets });
    return sets;
  }

  /** Reads the bundle's policies and scripts again once they may have changed. */
  private bundle(root: string): Bundle {
    const cached = this.bundles.get(root);
    const now = Date.now();
    if (cached && now - cached.checked < bundleLifetime) return cached;
    const policyFiles = this.list(path.join(root, 'policies'), '.xml');
    const scriptFiles = this.list(path.join(root, 'resources', 'jsc'), '.js');
    const flowFiles = ['proxies', 'targets', 'sharedflows'].flatMap(directory =>
      this.list(path.join(root, directory), '.xml'),
    );
    const stamp = [...policyFiles, ...scriptFiles, ...flowFiles]
      .map(file => `${file}@${this.version(file)}`)
      .join('|');
    if (cached && cached.stamp === stamp) {
      cached.checked = now;
      return cached;
    }

    const policies: Policy[] = [];
    for (const file of policyFiles) {
      const root = this.xmlRoot(file);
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
    const active = this.activePolicies(policies, flowFiles);
    const executed = new Set(
      active.flatMap(policy =>
        (javascriptPolicy(policy, root)?.scripts ?? []).map(script =>
          normalize(script).toLowerCase(),
        ),
      ),
    );
    const scripts: BundleScript[] = scriptFiles.map(file => ({
      file,
      sets: this.scriptSets(file),
    }));

    const variables = new Variables();
    for (const policy of active) {
      for (const entry of documented.variables) {
        if (
          entry.name.includes('{policy_name}') &&
          appliesTo(entry.name, policy.kind)
        ) {
          variables.addPattern(
            entry.name.replaceAll('{policy_name}', policy.name),
            entry,
            policy.nameSpan,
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
        if (!setsDocumented(policy.kind, policy.root!, entry)) continue;
        const name = entry.name
          .replaceAll('{policy_name}', policy.name)
          .replaceAll('{calloutResponse}', response)
          .replaceAll('{myRequest}', requestVariable ?? '');
        variables.addPattern(
          name,
          entry,
          entry.name.includes('{policy_name}') ? policy.nameSpan : undefined,
        );
      }
      for (const variable of configuredVariables(policy.kind, policy.root!)) {
        variables.add(variable.name, {
          setter: {
            text: `Set by the ${policyLabel(policy)}.`,
            link: variable.link,
          },
          location: {
            file: policy.file,
            start: variable.start,
            length: variable.end - variable.start,
          },
        });
      }
    }
    for (const script of scripts) {
      if (!executed.has(script.file.toLowerCase())) continue;
      for (const set of script.sets) {
        variables.add(set.name, {
          setter: {
            text: `Set by the script ${code(path.basename(script.file))}.`,
            link: `${objectModel}contextobjectreference-contextobjectmethods`,
          },
          location: {
            file: script.file,
            start: set.start,
            length: set.name.length,
          },
        });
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
   * Gives completions the icon of what they are: classes and modules for
   * built-ins, and a module for the start of flow variable names. Flow
   * variables also show their data type.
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
        ...(label.type ? { labelDetails: { description: label.type } } : {}),
      };
    }
    if (!declared || entry.kind !== kinds.variableElement) return entry;
    if (constructors.has(entry.name)) {
      return { ...entry, kind: kinds.classElement };
    }
    return namespaces.has(entry.name)
      ? { ...entry, kind: kinds.moduleElement }
      : entry;
  }

  getCompletionEntryDetails(
    program: ScriptProgram,
    ...args: Parameters<ts.LanguageService['getCompletionEntryDetails']>
  ): ts.CompletionEntryDetails | undefined {
    const details = program.service.getCompletionEntryDetails(...args);
    const [fileName, position, entryName, , source] = args;
    if (!details) return details;
    if (details.kind !== this.typescript.ScriptElementKind.string) {
      const symbol = program.service.getCompletionEntrySymbol(
        fileName,
        position,
        entryName,
        source,
      );
      return this.describeObject(details, this.declared(symbol));
    }
    const sourceFile = program.service.getProgram()?.getSourceFile(fileName);
    const docs =
      sourceFile && variableArgumentAt(this.typescript, sourceFile, position)
        ? program.variableDocs(entryName)
        : undefined;
    if (!docs) return details;
    // VS Code shows this text in the selected row in place of the label
    const type = program.variableLabel(entryName)?.type;
    return {
      ...details,
      displayParts: type ? [{ kind: 'text', text: type }] : [],
      documentation: [{ kind: 'text', text: docs }],
    };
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
          // The code above the hover shows the name already
          displayParts: [],
          documentation: [{ kind: 'text', text: docs }],
        };
      }
    }
    const info = (
      program.service.getQuickInfoAtPosition as (
        ...args: unknown[]
      ) => ts.QuickInfo | undefined
    )(fileName, position, ...rest);
    if (!info) return info;
    const [definition] =
      program.service.getDefinitionAtPosition(fileName, position) ?? [];
    if (definition?.fileName === program.declaration) {
      return { ...info, displayParts: [], canIncreaseVerbosityLevel: false };
    }
    if (definition?.fileName !== this.declarationsFile) return info;
    const described = this.describeObject(info, {
      container: definition.containerName,
      name: definition.name,
    });
    if (described === info) return info;
    return {
      ...described,
      // Of Apigee's objects, only signatures say more than the code
      displayParts: signatureKinds.has(info.kind) ? described.displayParts : [],
      // Expanding the types would show those that only serve completions
      canIncreaseVerbosityLevel: false,
    };
  }

  /** The interface and name of a symbol that Apigee's object model declares. */
  private declared(symbol: ts.Symbol | undefined): Member | undefined {
    const declaration = symbol?.declarations?.find(
      node => node.getSourceFile().fileName === this.declarationsFile,
    );
    if (!symbol || !declaration) return undefined;
    const { parent } = declaration;
    return {
      container: this.typescript.isInterfaceDeclaration(parent)
        ? parent.name.text
        : '',
      name: symbol.name,
    };
  }

  /**
   * Describes a member of Apigee's object model with a short signature, its
   * text, and the link to the docs. Leaves Rhino's built-ins as they are.
   */
  private describeObject<
    T extends {
      kind: string;
      displayParts?: ts.SymbolDisplayPart[];
      documentation?: ts.SymbolDisplayPart[];
      tags?: ts.JSDocTagInfo[];
    },
  >(info: T, member: Member | undefined): T {
    const section = member && objectSection(member);
    if (!section) return info;
    const text = (info.documentation ?? []).map(part => part.text).join('');
    return {
      ...info,
      displayParts: signatureKinds.has(info.kind)
        ? shortSignature(info.displayParts ?? [])
        : info.displayParts,
      documentation: [
        {
          kind: 'text',
          text: [text, docsLink(`${objectModel}${section}`)]
            .filter(Boolean)
            .join('\n\n'),
        },
      ],
      tags: [],
    };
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
