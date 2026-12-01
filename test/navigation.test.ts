import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { readXml } from '../src/bundle';
import {
  findDefinitions,
  findReferences,
  outline,
  symbolAt,
  type NamedSymbol,
  type Place,
  type Workspace,
} from '../src/navigation';
import { fixtureBundle } from './support';

const proxy = path.join(fixtureBundle, 'proxies', 'default.xml');
const limitPolicy = path.join(fixtureBundle, 'policies', 'SA-Limit.xml');
const target = path.join(fixtureBundle, 'targets', 'default.xml');

/** A workspace that reads from disk and knows the given bundle files. */
function workspaceOf(
  sharedFlowDescriptors: string[] = [],
  policyFiles: string[] = [],
): Workspace {
  return {
    read: readXml,
    sharedFlowDescriptors: async () => sharedFlowDescriptors,
    policyFiles: async () => policyFiles,
  };
}

/** Returns the symbol at the first occurrence of `marker` in a file. */
async function symbolIn(
  file: string,
  marker: string,
  kind: Parameters<typeof symbolAt>[2],
): Promise<NamedSymbol | undefined> {
  const xml = await readFile(file, 'utf8');
  const offset = xml.indexOf(marker);
  assert.ok(offset >= 0, `${marker} not in ${file}`);
  return symbolAt(xml, offset + 1, kind);
}

/** Returns a place as `file:line:character`, relative to `root`. */
function at(place: Place, root: string): string {
  const file = path.relative(root, place.file).replace(/\\/g, '/');
  return `${file}:${place.start.line}:${place.start.character}`;
}

let temporary: string;

before(async () => {
  temporary = await mkdtemp(path.join(tmpdir(), 'apigee-tools-navigation-'));
});

after(async () => {
  await rm(temporary, { recursive: true, force: true });
});

test('a step names its policy, and a policy file defines it', async () => {
  assert.deepEqual(await symbolIn(proxy, 'SA-Limit</Name>', 'proxyEndpoint'), {
    kind: 'policy',
    name: 'SA-Limit',
    start: (await readFile(proxy, 'utf8')).indexOf('SA-Limit</Name>'),
    end: (await readFile(proxy, 'utf8')).indexOf('SA-Limit</Name>') + 8,
    definition: false,
  });
  const definition = await symbolIn(limitPolicy, 'SA-Limit"', 'policy');
  assert.equal(definition?.kind, 'policy');
  assert.equal(definition?.definition, true);
  assert.equal(
    await symbolIn(proxy, 'MatchesPath', 'proxyEndpoint'),
    undefined,
  );
});

test('go to definition leads from a step to its policy', async () => {
  const step = await symbolIn(proxy, 'SA-Limit</Name>', 'proxyEndpoint');
  const places = await findDefinitions(step!, proxy, workspaceOf());
  assert.deepEqual(
    places.map(place => at(place, fixtureBundle)),
    ['policies/SA-Limit.xml:2:19'],
  );
});

test('go to definition leads from a route rule to its target endpoint', async () => {
  const route = await symbolIn(
    proxy,
    'default</TargetEndpoint>',
    'proxyEndpoint',
  );
  assert.equal(route?.kind, 'targetEndpoint');
  const places = await findDefinitions(route!, proxy, workspaceOf());
  assert.deepEqual(
    places.map(place => at(place, fixtureBundle)),
    ['targets/default.xml:1:22'],
  );
});

test('find references lists the steps that run a policy', async () => {
  const definition = await symbolIn(limitPolicy, 'SA-Limit"', 'policy');
  const references = await findReferences(
    definition!,
    limitPolicy,
    workspaceOf(),
    false,
  );
  assert.deepEqual(
    references.map(place => at(place, fixtureBundle)),
    ['proxies/default.xml:8:14'],
  );
  const withDefinition = await findReferences(
    definition!,
    limitPolicy,
    workspaceOf(),
    true,
  );
  assert.equal(withDefinition.length, 2);
});

test('find references lists the route rules of a target endpoint', async () => {
  const definition = await symbolIn(target, 'default"', 'targetEndpoint');
  const references = await findReferences(
    definition!,
    target,
    workspaceOf(),
    false,
  );
  assert.deepEqual(
    references.map(place => at(place, fixtureBundle)),
    ['proxies/default.xml:24:20'],
  );
});

test('route rules may name a target endpoint by its file name', async () => {
  const bundle = path.join(temporary, 'by-file', 'apiproxy');
  await mkdir(path.join(bundle, 'proxies'), { recursive: true });
  await mkdir(path.join(bundle, 'targets'));
  const proxyFile = path.join(bundle, 'proxies', 'default.xml');
  const targetFile = path.join(bundle, 'targets', 'backend.xml');
  await writeFile(
    proxyFile,
    '<ProxyEndpoint name="default">\n  <RouteRule name="r"><TargetEndpoint>backend</TargetEndpoint></RouteRule>\n</ProxyEndpoint>\n',
  );
  await writeFile(targetFile, '<TargetEndpoint name="primary"/>\n');

  const route = await symbolIn(proxyFile, 'backend<', 'proxyEndpoint');
  const definitions = await findDefinitions(route!, proxyFile, workspaceOf());
  assert.deepEqual(
    definitions.map(place => at(place, bundle)),
    ['targets/backend.xml:0:1'],
  );
  const definition = await symbolIn(targetFile, 'primary', 'targetEndpoint');
  const references = await findReferences(
    definition!,
    targetFile,
    workspaceOf(),
    false,
  );
  assert.deepEqual(
    references.map(place => at(place, bundle)),
    ['proxies/default.xml:1:38'],
  );
});

test('flow callouts and shared flow bundles lead to each other', async () => {
  const sharedFlow = path.join(temporary, 'cors', 'sharedflowbundle');
  const caller = path.join(temporary, 'shop', 'apiproxy', 'policies');
  await mkdir(sharedFlow, { recursive: true });
  await mkdir(caller, { recursive: true });
  const descriptor = path.join(sharedFlow, 'cors.xml');
  const callout = path.join(caller, 'FC-Cors.xml');
  await writeFile(descriptor, '<SharedFlowBundle name="cors"/>\n');
  await writeFile(
    callout,
    '<FlowCallout name="FC-Cors">\n  <SharedFlowBundle>cors</SharedFlowBundle>\n</FlowCallout>\n',
  );
  const workspace = workspaceOf([descriptor], [callout, limitPolicy]);

  const reference = await symbolIn(callout, 'cors<', 'policy');
  assert.equal(reference?.kind, 'sharedFlow');
  const definitions = await findDefinitions(reference!, callout, workspace);
  assert.deepEqual(
    definitions.map(place => at(place, temporary)),
    ['cors/sharedflowbundle/cors.xml:0:24'],
  );

  const definition = await symbolIn(descriptor, 'cors"', 'sharedFlowBundle');
  const references = await findReferences(
    definition!,
    descriptor,
    workspace,
    false,
  );
  assert.deepEqual(
    references.map(place => at(place, temporary)),
    ['shop/apiproxy/policies/FC-Cors.xml:1:20'],
  );
});

test('navigation reads unsaved text through the workspace', async () => {
  const step = await symbolIn(proxy, 'SA-Limit</Name>', 'proxyEndpoint');
  const workspace: Workspace = {
    ...workspaceOf(),
    read: async file =>
      file === limitPolicy ? '<SpikeArrest name="SA-Renamed"/>' : readXml(file),
  };
  assert.deepEqual(await findDefinitions(step!, proxy, workspace), []);
});

test('the outline shows flows, steps, connections, and route rules', async () => {
  const symbols = outline(await readFile(proxy, 'utf8'));
  const describe = (symbol: (typeof symbols)[number], depth = 0): string[] => [
    `${'  '.repeat(depth)}${symbol.kind} ${symbol.name}${
      symbol.detail ? ` (${symbol.detail})` : ''
    }`,
    ...symbol.children.flatMap(child => describe(child, depth + 1)),
  ];
  assert.deepEqual(
    symbols.flatMap(symbol => describe(symbol)),
    [
      'endpoint ProxyEndpoint default',
      '  flow PreFlow',
      '    phase Request',
      '      step OAS-Validate',
      '      step SA-Limit',
      '  flow get-hello ((proxy.pathsuffix MatchesPath "/hello") and (request.verb = "GET"))',
      '  property HTTPProxyConnection (/hello)',
      '  property default (default)',
    ],
  );
  assert.deepEqual(outline('<SpikeArrest name="SA-Limit"/>'), []);
});
