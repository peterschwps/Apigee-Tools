// Renaming a policy: its name attribute and file, the manifest entries and flow
// steps that reference it, and the flow variables that carry its name.
// Independent of VS Code, like navigation.
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import policyVariableData from '../data/policy-variables.json';
import { collectReferences, findBundleRoot, referencePattern } from './bundle';
import {
  place,
  symbolAt,
  type NamedSymbol,
  type Place,
  type Workspace,
} from './navigation';
import type { DocumentKind } from './spec';
import { parseXml, type XmlAttribute, type XmlNode } from './xml';

/**
 * Why a change is part of a rename: the policy itself, a manifest entry or
 * flow step, or a flow variable in the policy's bundle or in another bundle;
 * for a proxy or shared flow, the bundle itself, the bundles that call it, or
 * environment and test configuration.
 */
export type RenameGroup =
  | 'policy'
  | 'references'
  | 'variables'
  | 'otherBundles'
  | 'bundle'
  | 'callers'
  | 'configuration';

/** Replaces the range of a place with new text. */
export type RenameChange = Place & {
  text: string;
  group: RenameGroup;
  /** The name of the bundle that contains the file. */
  bundle: string;
  /** Whether the change may not belong to the rename and needs a check. */
  confirm?: boolean;
};

/** Moves a file or folder. */
export type RenameMove = { from: string; to: string };

/**
 * The changes of a rename at the original paths, and the files or folders
 * that move, in order.
 */
export type PlannedRename = { changes: RenameChange[]; moves: RenameMove[] };

/**
 * Lists the files of the workspace's bundles and configuration that a rename
 * may change.
 */
export type RenameWorkspace = Workspace & {
  /** Lists the text files of all bundles, for flow variables. */
  bundleFiles(): Promise<string[]>;
  /** Lists the top-level descriptors of the API proxy bundles. */
  proxyDescriptors(): Promise<string[]>;
  /** Lists environment deployments and flow hooks, and test API products. */
  configurationFiles(): Promise<string[]>;
};

/** Reports why something cannot be renamed, in words for the user. */
export class RenameError extends Error {}

// Flow variable prefixes by policy type, such as verifyapikey for VerifyAPIKey
const variablePrefixes: Readonly<Record<string, readonly string[]>> =
  policyVariableData.prefixes;

// Bundle directories whose flows use policies through steps
const stepDirectories = ['proxies', 'targets', 'sharedflows'];

// Files that may read flow variables: bundle XML and script resources
const variableFileExtensions = new Set([
  '.xml',
  '.js',
  '.jsc',
  '.py',
  '.xsl',
  '.xslt',
]);

const manifestRoots = new Set(['APIProxy', 'SharedFlowBundle']);

// Policy attributes that name another policy of the bundle: the
// authentication step of a product quota and the Quota policy to reset
const policyReferences = [
  { path: ['Quota', 'UseQuotaConfigInAPIProduct'], attribute: 'stepName' },
  {
    path: ['LLMTokenQuota', 'UseQuotaConfigInAPIProduct'],
    attribute: 'stepName',
  },
  { path: ['ResetQuota', 'Quota'], attribute: 'name' },
];

/**
 * Returns the policy name at an offset that a rename can start from: the root
 * name attribute of a policy, a flow step, or a manifest entry.
 */
export function policyNameAt(
  xml: string,
  offset: number,
  kind: DocumentKind | undefined,
): NamedSymbol | undefined {
  const symbol = symbolAt(xml, offset, kind);
  if (symbol) return symbol.kind === 'policy' ? symbol : undefined;
  if (kind !== 'apiProxy' && kind !== 'sharedFlowBundle') return undefined;

  // Manifest entries name the policy file without its extension
  const root = parseXml(xml).root;
  if (!root || !manifestRoots.has(root.name)) return undefined;
  for (const { text } of manifestEntries(root)) {
    if (text.start <= offset && offset <= text.end) {
      return {
        kind: 'policy',
        name: text.value,
        start: text.start,
        end: text.end,
        definition: false,
      };
    }
  }
  return undefined;
}

/**
 * Plans the rename of the policy that a symbol names. Throws a RenameError
 * when the policy cannot be found or the new name is invalid or taken.
 */
export async function planPolicyRename(
  symbol: NamedSymbol,
  filePath: string,
  newName: string,
  workspace: RenameWorkspace,
): Promise<PlannedRename> {
  const bundleRoot = findBundleRoot(filePath);
  if (!bundleRoot) {
    throw new RenameError(
      'Only policies inside an API proxy or shared flow bundle can be renamed.',
    );
  }
  checkName(newName);

  // Find the policy file and the names it is referenced by
  const policies = await policyFiles(bundleRoot, workspace);
  const definition = findDefinition(symbol, filePath, policies);
  if (!definition) {
    throw new RenameError(
      `Policy "${symbol.name}" was not found in this bundle.`,
    );
  }
  const oldName = definition.name;
  const oldStem = fileStem(definition.file);
  const newFile = path.join(
    path.dirname(definition.file),
    newName + path.extname(definition.file),
  );
  checkConflicts(newName, newFile, definition, policies);
  if (newName === oldName && newName === oldStem) {
    return { changes: [], moves: [] };
  }

  const bundle = bundleName(bundleRoot);
  const changes: RenameChange[] = [];
  const change = (
    file: string,
    xml: string,
    start: number,
    end: number,
    group: RenameGroup,
    owner = bundle,
  ): void => {
    changes.push({
      ...place(file, xml, start, end),
      text: newName,
      group,
      bundle: owner,
      ...(group === 'otherBundles' ? { confirm: true } : {}),
    });
  };

  // The policy itself, with a display name that repeats the old name
  const { file, xml, root } = definition;
  if (newName !== oldName) {
    change(file, xml, definition.nameStart, definition.nameEnd, 'policy');
    const displayName = root.children.find(
      child => child.name === 'DisplayName',
    )?.text;
    if (displayName?.value === oldName) {
      change(file, xml, displayName.start, displayName.end, 'policy');
    }
  }

  // Manifest entries name the file; flow steps name the policy
  for (const manifest of await manifestFiles(bundleRoot, workspace)) {
    for (const { text } of manifestEntries(manifest.root)) {
      if (text.value === oldStem && oldStem !== newName) {
        change(manifest.file, manifest.xml, text.start, text.end, 'references');
      }
    }
  }
  if (newName !== oldName) {
    for (const flow of await flowFiles(bundleRoot, workspace)) {
      for (const step of collectReferences(flow.root).steps) {
        if (step.value === oldName) {
          change(flow.file, flow.xml, step.start, step.end, 'references');
        }
      }
    }
    for (const policy of policies) {
      for (const reference of referencedPolicies(policy.root)) {
        if (reference.value === oldName) {
          change(
            policy.file,
            policy.xml,
            reference.valueStart!,
            reference.valueEnd!,
            'references',
          );
        }
      }
    }

    // Flow variables, in this bundle and in bundles sharing its flow context
    const prefixes = variablePrefixes[root.name] ?? [];
    const candidates = prefixes.length
      ? await variableFiles(bundleRoot, workspace)
      : [];
    for (const variableFile of candidates) {
      const text = await readOrSkip(variableFile, workspace);
      if (text === undefined) continue;
      const fileBundle = findBundleRoot(variableFile);
      const own = fileBundle === bundleRoot;
      for (const start of variableNameOffsets(text, prefixes, oldName)) {
        change(
          variableFile,
          text,
          start,
          start + oldName.length,
          own ? 'variables' : 'otherBundles',
          fileBundle ? bundleName(fileBundle) : bundle,
        );
      }
    }
  }

  return {
    changes,
    moves: oldStem === newName ? [] : [{ from: file, to: newFile }],
  };
}

/**
 * Returns the offsets of a policy name in flow variables that start with one
 * of the prefixes, such as `VA-Key` in `verifyapikey.VA-Key.client_id`.
 * Prefixes match in any case; the name matches exactly.
 */
export function variableNameOffsets(
  text: string,
  prefixes: readonly string[],
  name: string,
): number[] {
  if (!prefixes.length) return [];
  const prefix = prefixes.map(anyCase).join('|');
  // Name characters before the prefix or after the name extend the variable
  const pattern = new RegExp(
    `(?<![\\w.$%-])(?:${prefix})\\.${escapeRegExp(name)}(?![\\w$%-])`,
    'g',
  );
  return [...text.matchAll(pattern)].map(
    match => match.index + match[0].length - name.length,
  );
}

/** Throws unless a name is a valid policy name. */
function checkName(name: string): void {
  if (!name.trim()) throw new RenameError('Enter a policy name.');
  if (name !== name.trim()) {
    throw new RenameError('Policy names cannot start or end with spaces.');
  }
  if (!referencePattern.test(name)) {
    throw new RenameError(
      'Use only letters, digits, periods, underscores, hyphens, dollar signs, spaces, and percent signs.',
    );
  }
}

/** Throws if another policy of the bundle has the name or the file name. */
function checkConflicts(
  newName: string,
  newFile: string,
  definition: PolicyFile,
  policies: readonly PolicyFile[],
): void {
  for (const policy of policies) {
    if (policy.file === definition.file) continue;
    if (policy.name === newName) {
      throw new RenameError(
        `A policy named "${newName}" already exists in this bundle.`,
      );
    }
    // File systems may ignore case, so compare file names without it
    if (policy.file.toLowerCase() === newFile.toLowerCase()) {
      throw new RenameError(
        `The file "policies/${path.basename(policy.file)}" already exists.`,
      );
    }
  }
}

/** A policy file of a bundle with its root `name` attribute. */
type PolicyFile = {
  file: string;
  xml: string;
  root: XmlNode;
  name: string;
  /** Range of the raw attribute value. */
  nameStart: number;
  nameEnd: number;
};

/**
 * Finds the policy file a symbol names: the current file for a definition,
 * otherwise the file whose name attribute or, for manifest entries, file name
 * matches.
 */
function findDefinition(
  symbol: NamedSymbol,
  filePath: string,
  policies: readonly PolicyFile[],
): PolicyFile | undefined {
  if (symbol.definition) {
    return policies.find(policy => policy.file === filePath);
  }
  const byName = policies.find(policy => policy.name === symbol.name);
  const byFile = policies.find(policy => fileStem(policy.file) === symbol.name);
  // Manifest entries at the top of the bundle list file names
  const inManifest = path.dirname(filePath) === findBundleRoot(filePath);
  return inManifest ? (byFile ?? byName) : (byName ?? byFile);
}

/** Reads the policies of a bundle that have a root name attribute. */
async function policyFiles(
  bundleRoot: string,
  workspace: Workspace,
): Promise<PolicyFile[]> {
  const policies: PolicyFile[] = [];
  for (const file of await filesIn(path.join(bundleRoot, 'policies'))) {
    if (path.extname(file).toLowerCase() !== '.xml') continue;
    const xml = await readOrSkip(file, workspace);
    const root = xml === undefined ? undefined : parseXml(xml).root;
    const name = root?.attributes.find(attribute => attribute.name === 'name');
    if (
      xml !== undefined &&
      root &&
      name?.value &&
      name.valueStart !== undefined &&
      name.valueEnd !== undefined
    ) {
      policies.push({
        file,
        xml,
        root,
        name: name.value,
        nameStart: name.valueStart,
        nameEnd: name.valueEnd,
      });
    }
  }
  return policies;
}

/** Reads the proxy or shared flow descriptors at the top of a bundle. */
async function manifestFiles(
  bundleRoot: string,
  workspace: Workspace,
): Promise<ParsedFile[]> {
  return (await parsedXmlFiles([bundleRoot], workspace)).filter(manifest =>
    manifestRoots.has(manifest.root.name),
  );
}

/** Reads the proxy endpoints, target endpoints, and shared flows of a bundle. */
async function flowFiles(
  bundleRoot: string,
  workspace: Workspace,
): Promise<ParsedFile[]> {
  return parsedXmlFiles(
    stepDirectories.map(directory => path.join(bundleRoot, directory)),
    workspace,
  );
}

/**
 * Lists the files that may read flow variables: those of the policy's own
 * bundle, even outside the workspace, and those of the workspace's bundles.
 */
async function variableFiles(
  bundleRoot: string,
  workspace: RenameWorkspace,
): Promise<string[]> {
  const files = new Set([
    ...(await filesIn(bundleRoot, true)),
    ...(await workspace.bundleFiles()),
  ]);
  // Node.js resources may bring their dependencies along
  return [...files]
    .filter(
      file =>
        variableFileExtensions.has(path.extname(file).toLowerCase()) &&
        !file.split(path.sep).includes('node_modules'),
    )
    .sort();
}

type ParsedFile = { file: string; xml: string; root: XmlNode };

async function parsedXmlFiles(
  directories: readonly string[],
  workspace: Workspace,
): Promise<ParsedFile[]> {
  const parsed: ParsedFile[] = [];
  for (const directory of directories) {
    for (const file of await filesIn(directory)) {
      if (path.extname(file).toLowerCase() !== '.xml') continue;
      const xml = await readOrSkip(file, workspace);
      const root = xml === undefined ? undefined : parseXml(xml).root;
      if (xml !== undefined && root) parsed.push({ file, xml, root });
    }
  }
  return parsed;
}

/** Returns the attributes of a policy that name another policy. */
function referencedPolicies(root: XmlNode): XmlAttribute[] {
  return policyReferences.flatMap(({ path: [rootName, child], attribute }) => {
    if (root.name !== rootName) return [];
    return root.children
      .filter(node => node.name === child)
      .flatMap(node =>
        node.attributes.filter(
          found =>
            found.name === attribute &&
            found.valueStart !== undefined &&
            found.valueEnd !== undefined,
        ),
      );
  });
}

/** Returns the `Policies/Policy` entries of a manifest root. */
function manifestEntries(root: XmlNode) {
  return root.children
    .filter(block => block.name === 'Policies')
    .flatMap(block => block.children)
    .flatMap(node =>
      node.name === 'Policy' &&
      node.text &&
      referencePattern.test(node.text.value)
        ? [{ node, text: node.text }]
        : [],
    );
}

/** Lists the files of a directory, sorted; none if it cannot be read. */
export async function filesIn(
  directory: string,
  recursive = false,
): Promise<string[]> {
  try {
    const entries = await readdir(directory, {
      withFileTypes: true,
      recursive,
    });
    return entries
      .filter(entry => entry.isFile())
      .map(entry => path.join(entry.parentPath, entry.name))
      .sort();
  } catch {
    return [];
  }
}

/** Reads a file, or returns nothing if it cannot be read. */
export async function readOrSkip(
  file: string,
  workspace: Workspace,
): Promise<string | undefined> {
  try {
    return await workspace.read(file);
  } catch {
    return undefined;
  }
}

/** Returns the bundle's name: the directory that contains `apiproxy`. */
export function bundleName(bundleRoot: string): string {
  return path.basename(path.dirname(bundleRoot));
}

export function fileStem(file: string): string {
  return path.basename(file, path.extname(file));
}

/** Builds a pattern that matches text in any case. */
function anyCase(text: string): string {
  return [...text]
    .map(character =>
      /[a-z]/i.test(character)
        ? `[${character.toLowerCase()}${character.toUpperCase()}]`
        : escapeRegExp(character),
    )
    .join('');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
