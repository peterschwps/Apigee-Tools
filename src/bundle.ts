import type { Dirent } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { applyDirectives } from './directives';
import { removeElementEdit, type TextEdit } from './fixes';
import { classifyDocument, lint, type LintIssue } from './linter';
import type { DocumentSpec } from './spec';
import { parseXml, type XmlComment, type XmlNode, type XmlText } from './xml';

/** Describes how a policy references a resource: element and URL schemes. */
type ResourcePolicy = { element: string; schemes: readonly string[] };

const flowNameSource =
  'https://docs.cloud.google.com/apigee/docs/api-platform/reference/flow-configuration-reference#name';
const resourceSource =
  'https://docs.cloud.google.com/apigee/docs/api-platform/develop/resource-files#where-resources-are-stored';
const routeTargetSource =
  'https://docs.cloud.google.com/apigee/docs/api-platform/reference/api-proxy-configuration-reference#proxyendpoint-howtoconfigurerouterules';

// Static references; values with templates or other characters are not checked
export const referencePattern = /^[A-Za-z0-9._$ %\-]+$/;

// Policies that validate messages against a bundle resource
const resourcePolicies = new Map<string, ResourcePolicy>([
  ['OASValidation', { element: 'OASResource', schemes: ['oas'] }],
  ['MessageValidation', { element: 'ResourceURL', schemes: ['xsd', 'wsdl'] }],
]);

// Resource types that can be tracked through static URLs in bundle XML
const checkedResourceTypes = [
  'graphql',
  'js',
  'jsc',
  'oas',
  'wsdl',
  'xsd',
  'xsl',
];

/**
 * Returns the sorted policy names of the bundle containing the file, or none
 * outside a bundle.
 */
export async function bundlePolicyNames(filePath: string): Promise<string[]> {
  const bundleRoot = findBundleRoot(filePath);
  const names =
    bundleRoot && (await bundleNames(path.join(bundleRoot, 'policies')));
  return names ? [...names].sort() : [];
}

/**
 * Lints the references of a bundle document to other files of its bundle.
 * Those files are read from disk, so unsaved changes to them are not seen.
 */
export async function lintBundleReferences(
  xml: string,
  filePath: string,
): Promise<LintIssue[]> {
  const bundleRoot = findBundleRoot(filePath);
  if (!bundleRoot) return [];
  const document = parseXml(xml);
  if (document.syntaxIssues.length || !document.root) return [];
  const issues = await referenceIssues(xml, document.root, bundleRoot);
  return applyDirectives(xml, document.comments, issues);
}

/**
 * Lints a document together with its references to other files of its
 * bundle, leaving out the ignored rules.
 */
export async function lintFile(
  xml: string,
  filePath: string,
  specs: readonly DocumentSpec[],
  ignored: ReadonlySet<string> = new Set(),
): Promise<LintIssue[]> {
  const bundleIssues = await lintBundleReferences(xml, filePath);
  return [
    ...lint(xml, filePath, specs, ignored),
    ...bundleIssues.filter(issue => !ignored.has(issue.rule)),
  ];
}

/** Reads an XML file as text without the byte order mark that editors hide. */
export async function readXml(file: string): Promise<string> {
  return (await readFile(file, 'utf8')).replace(/^\uFEFF/, '');
}

/** Returns whether an error reports a missing file or directory. */
export function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

/** Runs the reference checks that apply to the root element. */
async function referenceIssues(
  xml: string,
  root: XmlNode,
  bundleRoot: string,
): Promise<LintIssue[]> {
  if (root.name === 'APIProxy' || root.name === 'SharedFlowBundle') {
    const [policies, resources] = await Promise.all([
      manifestPolicyIssues(xml, root, bundleRoot),
      unusedResourceIssues(root, bundleRoot),
    ]);
    return [...policies, ...resources];
  }
  const resourcePolicy = resourcePolicies.get(root.name);
  if (resourcePolicy) return resourceIssues(root, resourcePolicy, bundleRoot);
  if (['ProxyEndpoint', 'TargetEndpoint', 'SharedFlow'].includes(root.name)) {
    return flowReferenceIssues(root, bundleRoot);
  }
  return [];
}

/**
 * Reports policies listed in a proxy or shared flow manifest whose file is
 * missing from the bundle (AX112).
 */
async function manifestPolicyIssues(
  xml: string,
  root: XmlNode,
  bundleRoot: string,
): Promise<LintIssue[]> {
  const policies = root.children.flatMap(manifestPolicyReferences);
  if (!policies.length) return [];
  const files = await policyFileNames(bundleRoot);
  if (!files) return [];
  const reference =
    root.name === 'APIProxy' ? 'api-proxy' : 'shared-flow-bundle';
  const source = `https://docs.cloud.google.com/apigee/docs/api-platform/reference/${reference}-configuration-reference#baseconfiguration-baseconfigurationelements`;
  return policies
    .filter(({ text }) => !files.has(text.value))
    .map(({ node, text }) => ({
      rule: 'AX112',
      message: `Policy file "policies/${text.value}.xml" listed in this manifest was not found in this bundle.`,
      start: text.start,
      end: text.end,
      source,
      severity: 'warning',
      remove: {
        ...removeElementEdit(xml, node),
        title: 'Remove policy reference',
      },
      createFile: path.join(bundleRoot, 'policies', `${text.value}.xml`),
    }));
}

/** Returns the bulk edits offered on a manifest's Policies opening tag. */
export async function manifestPolicyFixes(
  xml: string,
  filePath: string,
  selectionStart: number,
  selectionEnd: number,
): Promise<{ title: string; edits: TextEdit[] }[]> {
  const kind = classifyDocument(filePath);
  if (kind !== 'apiProxy' && kind !== 'sharedFlowBundle') return [];
  const { root, comments, syntaxIssues } = parseXml(xml);
  const expectedRoot = kind === 'apiProxy' ? 'APIProxy' : 'SharedFlowBundle';
  if (syntaxIssues.length || root?.name !== expectedRoot) return [];
  const block = root.children.find(
    node =>
      node.name === 'Policies' &&
      selectionStart <=
        xml.indexOf('>', node.attributes.at(-1)?.valueEnd ?? node.nameEnd) &&
      selectionEnd >= node.start,
  );
  if (!block) return [];

  const files = await policyFileNames(path.dirname(filePath));
  if (!files) return [];
  const references = root.children.flatMap(manifestPolicyReferences);
  const orphaned = references.filter(({ text }) => !files.has(text.value));
  const listed = new Set(references.map(({ text }) => text.value));
  const missing = [...files].filter(
    name =>
      referencePattern.test(name) && name === name.trim() && !listed.has(name),
  );
  const fixes: { title: string; edits: TextEdit[] }[] = [];
  if (orphaned.length) {
    fixes.push({
      title: 'Remove orphaned references',
      edits: orphaned.map(({ node }) => removeElementEdit(xml, node)),
    });
  }
  if (missing.length) {
    fixes.push({
      title: 'Add missing policies',
      edits: sortedPolicyEdits(xml, root, block, missing, comments),
    });
  }

  // Sorting alone is offered whenever the listed entries are out of order
  const sortEdits = sortedPolicyEdits(xml, root, block, [], comments);
  if (sortEdits.length) {
    fixes.push({ title: 'Sort policies alphabetically', edits: sortEdits });
  }
  return fixes;
}

function manifestPolicyReferences(
  block: XmlNode,
): { node: XmlNode; text: XmlText }[] {
  if (block.name !== 'Policies') return [];
  return block.children.flatMap(node =>
    node.name === 'Policy' &&
    node.text &&
    referencePattern.test(node.text.value)
      ? [{ node, text: node.text }]
      : [],
  );
}

/** Manifest entries use file stems, independently of policy name attributes. */
async function policyFileNames(
  bundleRoot: string,
): Promise<Set<string> | undefined> {
  const entries = await readEntries(path.join(bundleRoot, 'policies'));
  return entries && new Set(entries.filter(isXmlFile).map(stem));
}

/**
 * Sorts the listed policies by name, inserts missing ones in order, and keeps
 * leading comments with their entries. Returns no edits for a sorted list.
 */
function sortedPolicyEdits(
  xml: string,
  root: XmlNode,
  block: XmlNode,
  missing: string[],
  comments: readonly XmlComment[],
): TextEdit[] {
  const compare = new Intl.Collator(undefined, {
    numeric: true,
    sensitivity: 'base',
  }).compare;
  const names = missing.sort(compare);
  const blockComments = comments.filter(
    comment => comment.start > block.nameEnd && comment.end < block.end,
  );
  let commentIndex = 0;
  const entries = manifestPolicyReferences(block).map(({ node, text }) => {
    let start = node.start;
    while (blockComments[commentIndex]?.end <= node.start) commentIndex++;
    // Keep an immediately preceding comment or suppression with its policy.
    for (let index = commentIndex - 1; index >= 0; index--) {
      const comment = blockComments[index];
      if (
        indentationAt(xml, comment.start) === undefined ||
        !/^[ \t]*\r?\n[ \t]*$/.test(xml.slice(comment.end, start))
      )
        break;
      start = comment.start;
    }

    // Keep a comment that follows the policy on the same line with it
    const trailing = blockComments[commentIndex];
    const end =
      trailing && /^[ \t]*$/.test(xml.slice(node.end, trailing.start))
        ? trailing.end
        : node.end;
    return { name: text.value, start, end, text: xml.slice(start, end) };
  });
  const sorted = [...entries].sort((a, b) => compare(a.name, b.name));
  const newline = xml.includes('\r\n') ? '\r\n' : '\n';
  const edits: TextEdit[] = [];
  let next = 0;
  for (const [index, slot] of entries.entries()) {
    const entry = sorted[index];
    const indent = indentationAt(xml, slot.start);
    const separator = indent === undefined ? '' : newline + indent;
    const contents: string[] = [];
    while (next < names.length && compare(names[next], entry.name) < 0) {
      contents.push(`<Policy>${names[next++]}</Policy>`);
    }
    contents.push(entry.text);
    const text = contents.join(separator);
    if (text !== slot.text)
      edits.push({ start: slot.start, end: slot.end, text });
  }
  if (next < names.length) {
    edits.push(insertPolicyReferences(xml, root, block, names.slice(next)));
  }
  return edits;
}

/** Appends entries after the last policy reference. */
function insertPolicyReferences(
  xml: string,
  root: XmlNode,
  block: XmlNode,
  names: readonly string[],
): TextEdit {
  const children = names.map(name => `<Policy>${name}</Policy>`);
  const selfClosing = xml.slice(block.end - 2, block.end) === '/>';
  const closeStart = selfClosing
    ? block.start + xml.slice(block.start, block.end - 2).trimEnd().length
    : xml.lastIndexOf('</', block.end - 1);
  const openingIndent = indentationAt(xml, block.start);
  const closingIndent = selfClosing
    ? openingIndent
    : indentationAt(xml, closeStart);
  const newline = xml.includes('\r\n') ? '\r\n' : '\n';
  const step =
    openingIndent?.slice(indentationAt(xml, root.start)?.length ?? 0) || '  ';
  const childIndent =
    block.children
      .map(child => indentationAt(xml, child.start))
      .find(indent => indent !== undefined) ?? (closingIndent ?? '') + step;
  const lines = children.map(child => childIndent + child + newline).join('');
  if (selfClosing) {
    return {
      start: closeStart,
      end: block.end,
      text:
        closingIndent === undefined
          ? `>${children.join('')}</Policies>`
          : `>${newline}${lines}${closingIndent}</Policies>`,
    };
  }
  const start = closeStart - (closingIndent?.length ?? 0);
  return {
    start,
    end: start,
    text: closingIndent === undefined ? children.join('') : lines,
  };
}

/** Gets the indentation of an offset when it begins an otherwise empty line. */
function indentationAt(xml: string, offset: number): string | undefined {
  const preceding = xml.slice(xml.lastIndexOf('\n', offset - 1) + 1, offset);
  return /^[ \t]*$/.test(preceding) ? preceding : undefined;
}

/** Warns about resource files with no static reference in the bundle (AX115). */
async function unusedResourceIssues(
  root: XmlNode,
  bundleRoot: string,
): Promise<LintIssue[]> {
  const resources = await Promise.all(
    checkedResourceTypes.map(async type => {
      const directory = path.join(bundleRoot, 'resources', type);
      const entries = await readEntries(directory);
      const files = (entries ?? [])
        .filter(entry => entry.isFile() && !entry.name.startsWith('.'))
        .map(entry => entry.name)
        .sort();
      return { type, directory, files, readable: entries !== undefined };
    }),
  );
  if (resources.some(resource => !resource.readable)) return [];
  const unused = new Map(
    resources
      .filter(({ files }) => files.length)
      .map(({ type, files }) => [type, new Set(files)]),
  );
  if (!unused.size) return [];

  const visit = (node: XmlNode): void => {
    const values = [node.text?.value, ...node.attributes.map(a => a.value)];
    for (const value of values) {
      const match = value && /^([a-z]+):\/\/(.+)$/.exec(value);
      if (!match) continue;
      const [, type, name] = match;
      for (const scheme of type === 'js' || type === 'jsc'
        ? ['js', 'jsc']
        : [type]) {
        // A templated URL can refer to any file of this type at runtime
        if (/\{[^{}]+\}/.test(name)) unused.delete(scheme);
        else unused.get(scheme)?.delete(name);
      }
    }
    for (const child of node.children) visit(child);
  };

  // The manifest's Resources list is an inventory, not a usage reference
  for (const child of root.children) {
    if (child.name !== 'Resources') visit(child);
  }
  const files: string[] = [];
  for (const directory of ['policies', 'proxies', 'targets', 'sharedflows']) {
    const fullPath = path.join(bundleRoot, directory);
    const entries = await readEntries(fullPath);
    if (!entries) return [];
    files.push(
      ...entries
        .filter(isXmlFile)
        .map(entry => path.join(fullPath, entry.name)),
    );
  }
  // WSDLs and schemas can themselves reference other bundle resources
  for (const { type, directory, files: names } of resources) {
    if (type !== 'wsdl' && type !== 'xsd') continue;
    files.push(...names.map(name => path.join(directory, name)));
  }
  try {
    for (const file of files) {
      const document = parseXml(await readXml(file));
      if (!document.root || document.syntaxIssues.length) return [];
      visit(document.root);
    }
  } catch {
    return [];
  }

  return [...unused].flatMap(([type, names]) =>
    [...names].map(name => ({
      rule: 'AX115',
      message: `Resource "resources/${type}/${name}" has no static reference in this bundle.`,
      start: root.nameStart,
      end: root.nameEnd,
      source: resourceSource,
      severity: 'warning' as const,
    })),
  );
}

/**
 * Warns when a validation policy references a resource file that is missing
 * from the bundle; it may still exist at environment scope (AX109).
 */
async function resourceIssues(
  root: XmlNode,
  policy: ResourcePolicy,
  bundleRoot: string,
): Promise<LintIssue[]> {
  const text = root.children.find(child => child.name === policy.element)?.text;
  if (!text || /\{[^{}]+\}/.test(text.value)) return [];
  const match = /^(oas|xsd|wsdl):\/\/([^/\\]+)$/.exec(text.value);
  if (!match || !policy.schemes.includes(match[1])) return [];
  const [, scheme, fileName] = match;
  const entries = await readEntries(path.join(bundleRoot, 'resources', scheme));
  if (!entries || entries.some(entry => entry.name === fileName)) return [];
  return [
    {
      rule: 'AX109',
      message: `Resource "${fileName}" is not in this bundle; it may exist at environment scope.`,
      start: text.start,
      end: text.end,
      source: resourceSource,
      severity: 'warning',
    },
  ];
}

/**
 * Reports flow steps that reference a missing policy (AX108) and route rules
 * that reference a missing target endpoint (AX111).
 */
async function flowReferenceIssues(
  root: XmlNode,
  bundleRoot: string,
): Promise<LintIssue[]> {
  const issues: LintIssue[] = [];
  const { steps, targets } = collectReferences(root);

  // Steps reference policies by their name attribute
  const policies = steps.length
    ? await bundleNames(path.join(bundleRoot, 'policies'))
    : undefined;
  for (const step of steps) {
    if (!policies || policies.has(step.value)) continue;
    issues.push({
      rule: 'AX108',
      message: `Policy "${step.value}" was not found in this bundle.`,
      start: step.start,
      end: step.end,
      source: flowNameSource,
    });
  }

  // Route rules reference targets by name attribute or by file name
  const endpoints = targets.length
    ? await bundleNames(path.join(bundleRoot, 'targets'), true)
    : undefined;
  for (const target of targets) {
    if (!endpoints || endpoints.has(target.value)) continue;
    issues.push({
      rule: 'AX111',
      message: `Target endpoint "${target.value}" was not found in this proxy bundle.`,
      start: target.start,
      end: target.end,
      source: routeTargetSource,
    });
  }
  return issues;
}

/** Collects static `Step/Name` and `RouteRule/TargetEndpoint` references. */
export function collectReferences(root: XmlNode): {
  steps: XmlText[];
  targets: XmlText[];
} {
  const steps: XmlText[] = [];
  const targets: XmlText[] = [];
  const visit = (node: XmlNode, parent?: XmlNode): void => {
    const reference = node.text;
    if (reference && referencePattern.test(reference.value)) {
      if (node.name === 'Name' && parent?.name === 'Step') {
        steps.push(reference);
      }
      if (node.name === 'TargetEndpoint' && parent?.name === 'RouteRule') {
        targets.push(reference);
      }
    }
    for (const child of node.children) visit(child, node);
  };
  visit(root);
  return { steps, targets };
}

/** Returns the enclosing `apiproxy` or `sharedflowbundle` directory. */
export function findBundleRoot(filePath: string): string | undefined {
  let directory = path.dirname(filePath);
  while (path.dirname(directory) !== directory) {
    const name = path.basename(directory).toLowerCase();
    if (name === 'apiproxy' || name === 'sharedflowbundle') return directory;
    directory = path.dirname(directory);
  }
  return undefined;
}

/**
 * Reads the root `name` attribute of each XML file in a bundle directory,
 * optionally adding the file names. Returns nothing when the directory cannot
 * be read.
 */
async function bundleNames(
  directory: string,
  includeFileNames = false,
): Promise<Set<string> | undefined> {
  const entries = await readEntries(directory);
  if (!entries) return undefined;
  const names = await Promise.all(
    entries.filter(isXmlFile).map(async entry => {
      const fileNames = includeFileNames ? [stem(entry)] : [];

      // Files that cannot be read contribute only their file name
      try {
        const xml = await readXml(path.join(directory, entry.name));
        const name = parseXml(xml).root?.attributes.find(
          attribute => attribute.name === 'name',
        )?.value;
        return name ? [name, ...fileNames] : fileNames;
      } catch {
        return fileNames;
      }
    }),
  );
  return new Set(names.flat());
}

/**
 * Lists a directory: empty when it does not exist, and nothing when it cannot
 * be read, so that callers skip checks they cannot decide.
 */
async function readEntries(directory: string): Promise<Dirent[] | undefined> {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    return isNotFound(error) ? [] : undefined;
  }
}

/** Returns whether an entry is an XML file, with the extension in any case. */
function isXmlFile(entry: Dirent): boolean {
  return entry.isFile() && entry.name.toLowerCase().endsWith('.xml');
}

/** Returns the name of an XML file without its extension. */
function stem(entry: Dirent): string {
  return entry.name.slice(0, -'.xml'.length);
}
