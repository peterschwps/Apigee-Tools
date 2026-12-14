// Renaming an API proxy or shared flow: its descriptor, descriptor file, and
// bundle folder, the bundles that call it, and the environment and test
// configuration that deploys it. Independent of VS Code, like navigation.
import { access } from 'node:fs/promises';
import path from 'node:path';
import { parseTree, type Node as JsonNode } from 'jsonc-parser';
import { findBundleRoot } from './bundle';
import { place } from './navigation';
import {
  bundleName,
  fileStem,
  readOrSkip,
  RenameError,
  type PlannedRename,
  type RenameChange,
  type RenameGroup,
  type RenameMove,
  type RenameWorkspace,
} from './rename';
import type { DocumentKind } from './spec';
import { parseXml, type XmlNode, type XmlText } from './xml';

export type BundleKind = 'apiProxy' | 'sharedFlow';

/**
 * A proxy or shared flow name in a document: the root `name` attribute of its
 * descriptor, or a reference that calls it. Offsets span the name.
 */
export type BundleSymbol = {
  kind: BundleKind;
  name: string;
  start: number;
  end: number;
  definition: boolean;
};

/** A descriptor of a proxy or shared flow with its root `name` attribute. */
type Descriptor = {
  file: string;
  xml: string;
  root: XmlNode;
  name: string;
  nameStart: number;
  nameEnd: number;
};

// Proxy and shared flow names, as the configuration reference allows them
const bundleNamePattern = /^[A-Za-z0-9_-]+$/;

const descriptorRoots: Record<BundleKind, string> = {
  apiProxy: 'APIProxy',
  sharedFlow: 'SharedFlowBundle',
};

const labels: Record<BundleKind, string> = {
  apiProxy: 'API proxy',
  sharedFlow: 'shared flow',
};

/**
 * Returns the proxy or shared flow named at an offset: the root name of a
 * descriptor, a FlowCallout's shared flow, or the proxy of a
 * LocalTargetConnection.
 */
export function bundleNameAt(
  xml: string,
  offset: number,
  kind: DocumentKind | undefined,
): BundleSymbol | undefined {
  const root = parseXml(xml).root;
  if (!root) return undefined;
  const within = (start?: number, end?: number) =>
    start !== undefined &&
    end !== undefined &&
    start <= offset &&
    offset <= end;

  // The descriptor's root name defines the proxy or shared flow
  const defined: BundleKind | undefined =
    kind === 'apiProxy'
      ? 'apiProxy'
      : kind === 'sharedFlowBundle'
        ? 'sharedFlow'
        : undefined;
  const name = root.attributes.find(attribute => attribute.name === 'name');
  if (
    defined &&
    root.name === descriptorRoots[defined] &&
    name?.value &&
    within(name.valueStart, name.valueEnd)
  ) {
    return {
      kind: defined,
      name: name.value,
      start: name.valueStart!,
      end: name.valueEnd!,
      definition: true,
    };
  }

  // Flow callouts call shared flows; local target connections chain proxies
  const reference = bundleReferences(root).find(({ text }) =>
    within(text.start, text.end),
  );
  return (
    reference && {
      kind: reference.kind,
      name: reference.text.value,
      start: reference.text.start,
      end: reference.text.end,
      definition: false,
    }
  );
}

/**
 * Plans the rename of the proxy or shared flow that a symbol names. Throws a
 * RenameError when it cannot be found or the new name is invalid or taken.
 */
export async function planBundleRename(
  symbol: BundleSymbol,
  filePath: string,
  newName: string,
  workspace: RenameWorkspace,
): Promise<PlannedRename> {
  const label = labels[symbol.kind];
  if (!bundleNamePattern.test(newName)) {
    throw new RenameError(
      'Use only letters, digits, underscores, and hyphens.',
    );
  }

  // Find the descriptor; a reference must name a single one
  const descriptors = await readDescriptors(symbol, filePath, workspace);
  const named = descriptors.filter(
    descriptor => descriptor.name === symbol.name,
  );
  if (!symbol.definition && named.length > 1) {
    throw new RenameError(
      `Several ${label}s named "${symbol.name}" are in the workspace. Start the rename at the name of the one to rename.`,
    );
  }
  const definition = symbol.definition
    ? descriptors.find(descriptor => descriptor.file === filePath)
    : named[0];
  if (!definition) {
    throw new RenameError(
      `No ${label} named "${symbol.name}" was found in the workspace.`,
    );
  }
  const oldName = definition.name;
  if (newName === oldName) return { changes: [], moves: [] };
  if (descriptors.some(descriptor => descriptor.name === newName)) {
    throw new RenameError(
      `${symbol.kind === 'apiProxy' ? 'An' : 'A'} ${label} named "${newName}" already exists in the workspace.`,
    );
  }
  const moves = await plannedMoves(definition.file, oldName, newName);

  // References may mean another bundle of the same name, so they need a check
  const confirm = named.length > 1;
  const changes: RenameChange[] = [];
  const change = (
    file: string,
    text: string,
    start: number,
    end: number,
    group: RenameGroup,
    owner: string,
  ): void => {
    changes.push({
      ...place(file, text, start, end),
      text: newName,
      group,
      bundle: owner,
      ...(confirm && group !== 'bundle' ? { confirm } : {}),
    });
  };

  // The descriptor, with a display name that repeats the old name
  const { file, xml, root } = definition;
  const owner = bundleName(path.dirname(file));
  change(file, xml, definition.nameStart, definition.nameEnd, 'bundle', owner);
  const displayName = root.children.find(
    child => child.name === 'DisplayName',
  )?.text;
  if (displayName?.value === oldName) {
    change(file, xml, displayName.start, displayName.end, 'bundle', owner);
  }

  // Flow callouts and local target connections in all bundles
  for (const caller of await workspace.bundleFiles()) {
    if (path.extname(caller).toLowerCase() !== '.xml') continue;
    const text = await readOrSkip(caller, workspace);
    if (!text?.includes(oldName)) continue;
    const callerRoot = parseXml(text).root;
    if (!callerRoot) continue;
    const callerRootDirectory = findBundleRoot(caller);
    for (const reference of bundleReferences(callerRoot)) {
      if (reference.kind === symbol.kind && reference.text.value === oldName) {
        change(
          caller,
          text,
          reference.text.start,
          reference.text.end,
          'callers',
          callerRootDirectory ? bundleName(callerRootDirectory) : '',
        );
      }
    }
  }

  // Deployments and flow hooks of environments, and API products of tests
  for (const configuration of await workspace.configurationFiles()) {
    const text = await readOrSkip(configuration, workspace);
    if (!text?.includes(oldName)) continue;
    const owner = path.basename(path.dirname(configuration));
    for (const value of configuredNames(configuration, text, symbol.kind)) {
      if (value.value === oldName) {
        // The JSON string node includes its quotes
        change(
          configuration,
          text,
          value.offset + 1,
          value.offset + value.length - 1,
          'configuration',
          owner,
        );
      }
    }
  }
  return { changes, moves };
}

/** Returns the names of shared flows and proxies that a document calls. */
function bundleReferences(
  root: XmlNode,
): { kind: BundleKind; text: XmlText }[] {
  const references: { kind: BundleKind; text: XmlText }[] = [];
  if (root.name === 'FlowCallout') {
    for (const child of root.children) {
      if (child.name === 'SharedFlowBundle' && child.text) {
        references.push({ kind: 'sharedFlow', text: child.text });
      }
    }
  }
  if (root.name === 'TargetEndpoint' || root.name === 'ServiceCallout') {
    const connections = root.children.filter(
      child => child.name === 'LocalTargetConnection',
    );
    for (const child of connections.flatMap(node => node.children)) {
      if (child.name === 'APIProxy' && child.text) {
        references.push({ kind: 'apiProxy', text: child.text });
      }
    }
  }
  // Names with templates are resolved at runtime
  return references.filter(({ text }) => bundleNamePattern.test(text.value));
}

/**
 * Reads the descriptors of all proxies or shared flows of the workspace and
 * the current file, which may lie outside it.
 */
async function readDescriptors(
  symbol: BundleSymbol,
  filePath: string,
  workspace: RenameWorkspace,
): Promise<Descriptor[]> {
  const files = new Set(
    symbol.kind === 'apiProxy'
      ? await workspace.proxyDescriptors()
      : await workspace.sharedFlowDescriptors(),
  );
  if (symbol.definition) files.add(filePath);
  const descriptors: Descriptor[] = [];
  for (const file of [...files].sort()) {
    const xml = await readOrSkip(file, workspace);
    const root = xml === undefined ? undefined : parseXml(xml).root;
    if (!root || root.name !== descriptorRoots[symbol.kind]) continue;
    const name = root.attributes.find(attribute => attribute.name === 'name');
    if (
      xml !== undefined &&
      name?.value &&
      name.valueStart !== undefined &&
      name.valueEnd !== undefined
    ) {
      descriptors.push({
        file,
        xml,
        root,
        name: name.value,
        nameStart: name.valueStart,
        nameEnd: name.valueEnd,
      });
    }
  }
  return descriptors;
}

/**
 * Moves the descriptor file and the folder around the bundle when they carry
 * the old name. Throws if a file or folder of the new name exists.
 */
async function plannedMoves(
  descriptor: string,
  oldName: string,
  newName: string,
): Promise<RenameMove[]> {
  const moves: RenameMove[] = [];
  const move = async (from: string, to: string): Promise<void> => {
    // File systems may ignore case, so a change of case is no conflict
    if (from.toLowerCase() !== to.toLowerCase() && (await exists(to))) {
      throw new RenameError(`"${path.basename(to)}" already exists.`);
    }
    moves.push({ from, to });
  };
  const bundleRoot = path.dirname(descriptor);
  if (fileStem(descriptor) === oldName) {
    await move(
      descriptor,
      path.join(bundleRoot, newName + path.extname(descriptor)),
    );
  }
  const folder = path.dirname(bundleRoot);
  if (path.basename(folder) === oldName) {
    await move(folder, path.join(path.dirname(folder), newName));
  }
  return moves;
}

/**
 * Returns the JSON strings that name a proxy or shared flow in a deployments,
 * flow hooks, or API products file, by its file name.
 */
function configuredNames(
  file: string,
  text: string,
  kind: BundleKind,
): JsonNode[] {
  const root = parseTree(text);
  if (!root) return [];
  const strings = (node: JsonNode | undefined): JsonNode[] =>
    node?.type === 'string' ? [node] : [];
  switch (path.basename(file)) {
    // Entries are names or objects with a name and a service account
    case 'deployments.json':
      return (
        property(root, kind === 'apiProxy' ? 'proxies' : 'sharedflows')
          ?.children ?? []
      ).flatMap(entry =>
        entry.type === 'object'
          ? strings(property(entry, 'name'))
          : strings(entry),
      );
    case 'flowhooks.json':
      return kind === 'sharedFlow'
        ? (root.children ?? []).flatMap(hook =>
            strings(property(hook.children?.[1], 'sharedFlow')),
          )
        : [];
    case 'products.json':
      return kind === 'apiProxy' && root.type === 'array'
        ? (root.children ?? []).flatMap(product =>
            (property(product, 'proxies')?.children ?? []).flatMap(strings),
          )
        : [];
    default:
      return [];
  }
}

/** Returns the value of an object's property. */
function property(
  node: JsonNode | undefined,
  key: string,
): JsonNode | undefined {
  if (node?.type !== 'object') return undefined;
  return node.children?.find(child => child.children?.[0]?.value === key)
    ?.children?.[1];
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}
