// Editor navigation in bundle XML: what a position names, where that is
// defined, where it is used, and the outline of flow documents. Independent of
// VS Code, like the linter.
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { collectReferences, findBundleRoot, referencePattern } from './bundle';
import { conditionOnOneLine } from './conditions';
import type { DocumentKind } from './spec';
import { lineColumn, parseXml, type XmlNode } from './xml';

/** What a name refers to. */
export type SymbolKind = 'policy' | 'targetEndpoint' | 'sharedFlow';

/**
 * A name in a document: a reference such as `Step/Name`, or the root `name`
 * attribute that defines it. Offsets span the name.
 */
export type NamedSymbol = {
  kind: SymbolKind;
  name: string;
  start: number;
  end: number;
  definition: boolean;
};

/** A zero-based line and character, as editors count them. */
export type Position = { line: number; character: number };

/** A range in a file. */
export type Place = { file: string; start: Position; end: Position };

/** How navigation reads files and finds those beyond the current bundle. */
export type Workspace = {
  /** Reads a file, preferring unsaved editor content. */
  read(file: string): Promise<string>;
  /** Lists the top-level descriptors of the shared flow bundles. */
  sharedFlowDescriptors(): Promise<string[]>;
  /** Lists the policy files of all bundles. */
  policyFiles(): Promise<string[]>;
};

/** A symbol of the outline, with offsets in the document. */
export type OutlineSymbol = {
  name: string;
  detail?: string;
  kind: OutlineKind;
  start: number;
  end: number;
  /** The part that names the symbol, such as the step's policy name. */
  selectionStart: number;
  selectionEnd: number;
  children: OutlineSymbol[];
};

export type OutlineKind = 'endpoint' | 'flow' | 'phase' | 'step' | 'property';

// Document kinds whose root `name` attribute defines a symbol
const definingRoots: Partial<Record<DocumentKind, SymbolKind>> = {
  policy: 'policy',
  targetEndpoint: 'targetEndpoint',
  sharedFlowBundle: 'sharedFlow',
};

// Bundle directories whose flows use policies through steps
const stepDirectories = ['proxies', 'targets', 'sharedflows'];

/** Returns the policy, target endpoint, or shared flow named at an offset. */
export function symbolAt(
  xml: string,
  offset: number,
  kind: DocumentKind | undefined,
): NamedSymbol | undefined {
  const root = parseXml(xml).root;
  if (!root) return undefined;
  const within = (start?: number, end?: number) =>
    start !== undefined &&
    end !== undefined &&
    start <= offset &&
    offset <= end;

  // The root name defines the document's policy, target, or shared flow
  const name = root.attributes.find(attribute => attribute.name === 'name');
  const defines = kind && definingRoots[kind];
  if (defines && name?.value && within(name.valueStart, name.valueEnd)) {
    return {
      kind: defines,
      name: name.value,
      start: name.valueStart!,
      end: name.valueEnd!,
      definition: true,
    };
  }

  // Otherwise the offset has to lie in the text of a referencing element
  const ancestry = nodePath(root, offset);
  const node = ancestry.at(-1);
  const parent = ancestry.at(-2);
  const text = node?.text;
  if (!node || !text || !within(text.start, text.end)) return undefined;
  if (!referencePattern.test(text.value)) return undefined;
  const reference = (referenced: SymbolKind): NamedSymbol => ({
    kind: referenced,
    name: text.value,
    start: text.start,
    end: text.end,
    definition: false,
  });
  if (node.name === 'Name' && parent?.name === 'Step') {
    return reference('policy');
  }
  if (node.name === 'TargetEndpoint' && parent?.name === 'RouteRule') {
    return reference('targetEndpoint');
  }
  if (
    node.name === 'SharedFlowBundle' &&
    parent === root &&
    root.name === 'FlowCallout'
  ) {
    return reference('sharedFlow');
  }
  return undefined;
}

/**
 * Returns where a symbol is defined: the policy or target endpoint of the same
 * bundle, or the shared flow bundle of that name in the workspace. A
 * definition leads to itself, so that editors offer its references instead.
 */
export async function findDefinitions(
  symbol: NamedSymbol,
  filePath: string,
  workspace: Workspace,
): Promise<Place[]> {
  if (symbol.definition) {
    const xml = await workspace.read(filePath);
    return [place(filePath, xml, symbol.start, symbol.end)];
  }
  if (symbol.kind === 'sharedFlow') {
    return definedIn(
      await workspace.sharedFlowDescriptors(),
      symbol.name,
      workspace,
      false,
    );
  }
  const bundleRoot = findBundleRoot(filePath);
  if (!bundleRoot) return [];
  const directory = symbol.kind === 'policy' ? 'policies' : 'targets';
  // Route rules may also name a target endpoint by its file name
  return definedIn(
    await xmlFilesIn(path.join(bundleRoot, directory)),
    symbol.name,
    workspace,
    symbol.kind === 'targetEndpoint',
  );
}

/**
 * Returns where a symbol is used: steps of the bundle's flows for a policy,
 * route rules for a target endpoint, and flow callouts of any bundle for a
 * shared flow. Definitions are included on request.
 */
export async function findReferences(
  symbol: NamedSymbol,
  filePath: string,
  workspace: Workspace,
  includeDefinitions: boolean,
): Promise<Place[]> {
  const definitions = await findDefinitions(
    { ...symbol, definition: false },
    filePath,
    workspace,
  );
  let references: Place[];
  if (symbol.kind === 'sharedFlow') {
    references = await flowCallouts(symbol.name, workspace);
  } else {
    const bundleRoot = findBundleRoot(filePath);
    // A target endpoint is also referenced by the file name it is defined in
    const names = new Set([
      symbol.name,
      ...(symbol.kind === 'targetEndpoint'
        ? definitions.map(definition => fileStem(definition.file))
        : []),
    ]);
    references = bundleRoot
      ? await flowReferences(bundleRoot, symbol.kind, names, workspace)
      : [];
  }
  return includeDefinitions ? [...definitions, ...references] : references;
}

/**
 * Returns the outline of a proxy endpoint, target endpoint, or shared flow:
 * its flows with their steps, route rules, and connections.
 */
export function outline(xml: string): OutlineSymbol[] {
  const root = parseXml(xml).root;
  if (
    !root ||
    !['ProxyEndpoint', 'TargetEndpoint', 'SharedFlow'].includes(root.name)
  ) {
    return [];
  }
  const named = nameAttribute(root);
  return [
    {
      name: named ? `${root.name} ${named.value}` : root.name,
      kind: 'endpoint',
      start: root.start,
      end: root.end,
      ...selection(root, named),
      children: outlineChildren(root),
    },
  ];
}

/** Lists the symbols of an element's children, flattening the containers. */
function outlineChildren(node: XmlNode): OutlineSymbol[] {
  return node.children.flatMap(child => {
    switch (child.name) {
      case 'Flows':
      case 'FaultRules':
        return outlineChildren(child);
      case 'PreFlow':
      case 'PostFlow':
      case 'PostClientFlow':
      case 'Flow':
      case 'EventFlow':
      case 'FaultRule':
      case 'DefaultFaultRule':
        return [symbol(child, 'flow', conditionOf(child))];
      case 'Request':
      case 'Response': {
        const children = outlineChildren(child);
        return children.length ? [{ ...symbol(child, 'phase'), children }] : [];
      }
      case 'Step':
        return [stepSymbol(child)];
      case 'RouteRule':
        return [
          symbol(
            child,
            'property',
            [textOf(child, 'TargetEndpoint'), conditionOf(child)]
              .filter(Boolean)
              .join(' · ') || undefined,
          ),
        ];
      case 'HTTPProxyConnection':
        return [symbol(child, 'property', textOf(child, 'BasePath'))];
      case 'HTTPTargetConnection':
        return [symbol(child, 'property', textOf(child, 'URL'))];
      case 'LocalTargetConnection':
        return [
          symbol(
            child,
            'property',
            textOf(child, 'APIProxy') ?? textOf(child, 'Path'),
          ),
        ];
      default:
        return [];
    }
  });
}

/** Returns the symbol of a flow-like element, named by its name attribute. */
function symbol(
  node: XmlNode,
  kind: OutlineKind,
  detail?: string,
): OutlineSymbol {
  const named = nameAttribute(node);
  return {
    name: named?.value ?? node.name,
    detail,
    kind,
    start: node.start,
    end: node.end,
    ...selection(node, named),
    children: kind === 'flow' ? outlineChildren(node) : [],
  };
}

/** Returns the symbol of a step, named by the policy it runs. */
function stepSymbol(step: XmlNode): OutlineSymbol {
  const policy = step.children.find(child => child.name === 'Name')?.text;
  return {
    name: policy?.value ?? 'Step',
    detail: conditionOf(step),
    kind: 'step',
    start: step.start,
    end: step.end,
    selectionStart: policy?.start ?? step.nameStart,
    selectionEnd: policy?.end ?? step.nameEnd,
    children: [],
  };
}

/** Returns a condition on one line, also when it is formatted over several. */
function conditionOf(node: XmlNode): string | undefined {
  const text = textOf(node, 'Condition');
  return text === undefined ? undefined : conditionOnOneLine(text);
}

function textOf(node: XmlNode, child: string): string | undefined {
  return node.children.find(element => element.name === child)?.text?.value;
}

function nameAttribute(node: XmlNode) {
  const named = node.attributes.find(attribute => attribute.name === 'name');
  return named?.value ? named : undefined;
}

/** Selects the name attribute's value, or else the element name. */
function selection(
  node: XmlNode,
  named: ReturnType<typeof nameAttribute>,
): { selectionStart: number; selectionEnd: number } {
  return named?.valueStart !== undefined && named.valueEnd !== undefined
    ? { selectionStart: named.valueStart, selectionEnd: named.valueEnd }
    : { selectionStart: node.nameStart, selectionEnd: node.nameEnd };
}

/** Returns the elements from the root down to the deepest one at an offset. */
function nodePath(root: XmlNode, offset: number): XmlNode[] {
  const path = [root];
  for (let node: XmlNode | undefined = root; node;) {
    node = node.children.find(
      child => child.start <= offset && offset <= child.end,
    );
    if (node) path.push(node);
  }
  return path;
}

/**
 * Returns the root `name` attributes among files that equal a name, or, when
 * allowed and no attribute matches, the files whose name equals it.
 */
async function definedIn(
  files: readonly string[],
  name: string,
  workspace: Workspace,
  byFileName: boolean,
): Promise<Place[]> {
  const places: Place[] = [];
  const named: Place[] = [];
  for (const file of files) {
    const xml = await readOrSkip(file, workspace);
    const root = xml === undefined ? undefined : parseXml(xml).root;
    if (!xml || !root) continue;
    const attribute = nameAttribute(root);
    if (attribute?.value === name) {
      places.push(place(file, xml, attribute.valueStart!, attribute.valueEnd!));
    } else if (byFileName && fileStem(file) === name) {
      named.push(place(file, xml, root.nameStart, root.nameEnd));
    }
  }
  return places.length ? places : named;
}

/** Returns the steps or route rules of a bundle that name one of `names`. */
async function flowReferences(
  bundleRoot: string,
  kind: 'policy' | 'targetEndpoint',
  names: ReadonlySet<string>,
  workspace: Workspace,
): Promise<Place[]> {
  const directories = kind === 'policy' ? stepDirectories : ['proxies'];
  const files = (
    await Promise.all(
      directories.map(directory =>
        xmlFilesIn(path.join(bundleRoot, directory)),
      ),
    )
  ).flat();
  const places: Place[] = [];
  for (const file of files) {
    const xml = await readOrSkip(file, workspace);
    const root = xml === undefined ? undefined : parseXml(xml).root;
    if (!xml || !root) continue;
    const { steps, targets } = collectReferences(root);
    for (const text of kind === 'policy' ? steps : targets) {
      if (names.has(text.value)) {
        places.push(place(file, xml, text.start, text.end));
      }
    }
  }
  return places;
}

/** Returns the flow callouts of the workspace that call a shared flow. */
async function flowCallouts(
  name: string,
  workspace: Workspace,
): Promise<Place[]> {
  const places: Place[] = [];
  for (const file of await workspace.policyFiles()) {
    const xml = await readOrSkip(file, workspace);
    const root = xml === undefined ? undefined : parseXml(xml).root;
    if (!xml || root?.name !== 'FlowCallout') continue;
    const text = root.children.find(
      child => child.name === 'SharedFlowBundle',
    )?.text;
    if (text?.value === name) {
      places.push(place(file, xml, text.start, text.end));
    }
  }
  return places;
}

/** Lists the XML files of a directory, sorted; none if it cannot be read. */
async function xmlFilesIn(directory: string): Promise<string[]> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries
      .filter(
        entry => entry.isFile() && entry.name.toLowerCase().endsWith('.xml'),
      )
      .map(entry => path.join(directory, entry.name))
      .sort();
  } catch {
    return [];
  }
}

/** Reads a file, or returns nothing if it cannot be read. */
async function readOrSkip(
  file: string,
  workspace: Workspace,
): Promise<string | undefined> {
  try {
    return await workspace.read(file);
  } catch {
    return undefined;
  }
}

function fileStem(file: string): string {
  return path.basename(file, path.extname(file));
}

/** Converts offsets of a file's text to a place. */
export function place(
  file: string,
  xml: string,
  start: number,
  end: number,
): Place {
  return { file, start: position(xml, start), end: position(xml, end) };
}

function position(xml: string, offset: number): Position {
  const { line, column } = lineColumn(xml, offset);
  return { line: line - 1, character: column - 1 };
}
