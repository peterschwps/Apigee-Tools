import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { readXml } from '../src/bundle';
import {
  bundleNameAt,
  planBundleRename,
  type BundleSymbol,
} from '../src/bundleRename';
import {
  RenameError,
  type PlannedRename,
  type RenameWorkspace,
} from '../src/rename';

let root: string;

// An Apigee workspace in Cloud Code: two proxies that chain a third one, a
// shared flow called by a flow callout and a flow hook, and the environment
// and test configuration that deploys them
const files: Record<string, string> = {
  'apiproxies/orders/apiproxy/orders.xml':
    '<APIProxy name="orders">\n  <DisplayName>orders</DisplayName>\n</APIProxy>\n',
  'apiproxies/orders/apiproxy/policies/FC-Security.xml':
    '<FlowCallout name="FC-Security">\n  <SharedFlowBundle>security</SharedFlowBundle>\n</FlowCallout>\n',
  'apiproxies/orders/apiproxy/targets/default.xml':
    '<TargetEndpoint name="default">\n  <LocalTargetConnection>\n    <APIProxy>inventory</APIProxy>\n    <ProxyEndpoint>default</ProxyEndpoint>\n  </LocalTargetConnection>\n</TargetEndpoint>\n',
  'apiproxies/inventory-api/apiproxy/inventory.xml':
    '<APIProxy name="inventory">\n  <DisplayName>Inventory</DisplayName>\n</APIProxy>\n',
  'apiproxies/gateway/apiproxy/gateway.xml': '<APIProxy name="gateway"/>\n',
  'apiproxies/gateway/apiproxy/policies/SC-Inventory.xml':
    '<ServiceCallout name="SC-Inventory">\n  <LocalTargetConnection>\n    <APIProxy>inventory</APIProxy>\n    <ProxyEndpoint>default</ProxyEndpoint>\n  </LocalTargetConnection>\n</ServiceCallout>\n',
  'sharedflows/security/sharedflowbundle/security.xml':
    '<SharedFlowBundle name="security">\n  <DisplayName>security</DisplayName>\n</SharedFlowBundle>\n',
  'sharedflows/taken/README.md': 'A folder that is not a bundle.\n',
  'archive/security/sharedflowbundle/security.xml':
    '<SharedFlowBundle name="security"/>\n',
  'environments/test/deployments.json':
    '{\n  "proxies": ["orders", { "name": "inventory", "serviceAccount": "sa@example.com" }],\n  "sharedflows": ["security"]\n}\n',
  'environments/test/flowhooks.json':
    '{\n  "PreProxyFlowHook": { "continueOnError": false, "sharedFlow": "security" }\n}\n',
  'tests/shop/products.json':
    '[\n  { "name": "shop", "proxies": ["inventory", "orders"] }\n]\n',
};

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'apigee-tools-bundle-rename-'));
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A workspace of the files on disk, optionally without the archive. */
async function workspaceOf(withArchive = false): Promise<RenameWorkspace> {
  const all = (await readdir(root, { recursive: true }))
    .map(file => file.replace(/\\/g, '/'))
    .filter(file => withArchive || !file.startsWith('archive/'))
    .sort();
  const matching = (pattern: RegExp) => async () =>
    all.filter(file => pattern.test(file)).map(file => path.join(root, file));
  return {
    read: readXml,
    policyFiles: matching(/\/policies\/[^/]+\.xml$/),
    bundleFiles: matching(/\/(?:apiproxy|sharedflowbundle)\/.+\.xml$/),
    proxyDescriptors: matching(/\/apiproxy\/[^/]+\.xml$/),
    sharedFlowDescriptors: matching(/\/sharedflowbundle\/[^/]+\.xml$/),
    configurationFiles: matching(
      /^(?:environments\/[^/]+\/(?:deployments|flowhooks)|tests\/[^/]+\/products)\.json$/,
    ),
  };
}

/** Returns the bundle symbol at the first occurrence of a marker in a file. */
async function symbolIn(
  file: string,
  marker: string,
): Promise<BundleSymbol | undefined> {
  const xml = await readFile(path.join(root, file), 'utf8');
  const offset = xml.indexOf(marker);
  assert.ok(offset >= 0, `${marker} not in ${file}`);
  const kind = /\/(?:apiproxy|sharedflowbundle)\/[^/]+\.xml$/.test(file)
    ? file.includes('/apiproxy/')
      ? 'apiProxy'
      : 'sharedFlowBundle'
    : file.includes('/targets/')
      ? 'targetEndpoint'
      : 'policy';
  return bundleNameAt(xml, offset + 1, kind);
}

/** Plans a rename from the first occurrence of a marker in a file. */
async function renameAt(
  file: string,
  marker: string,
  newName: string,
  withArchive = false,
): Promise<PlannedRename> {
  const symbol = await symbolIn(file, marker);
  assert.ok(symbol, `no bundle name at ${marker}`);
  return planBundleRename(
    symbol,
    path.join(root, file),
    newName,
    await workspaceOf(withArchive),
  );
}

/** Lists changes as `file:line group: replaced text`, `?` if unconfirmed. */
async function describe(rename: PlannedRename): Promise<string[]> {
  return Promise.all(
    rename.changes.map(async change => {
      const lines = (await readFile(change.file, 'utf8')).split('\n');
      const text = lines[change.start.line].slice(
        change.start.character,
        change.end.character,
      );
      const file = path.relative(root, change.file).replace(/\\/g, '/');
      const mark = change.confirm ? '?' : '';
      return `${file}:${change.start.line + 1} ${change.group}${mark}: ${text}`;
    }),
  );
}

function relativeMoves(rename: PlannedRename): string[] {
  return rename.moves.map(({ from, to }) =>
    [from, to]
      .map(file => path.relative(root, file).replace(/\\/g, '/'))
      .join(' -> '),
  );
}

test('a rename starts at a descriptor name or a reference to a bundle', async () => {
  const names = await Promise.all(
    [
      ['apiproxies/orders/apiproxy/orders.xml', 'orders"'],
      ['sharedflows/security/sharedflowbundle/security.xml', 'security"'],
      ['apiproxies/orders/apiproxy/policies/FC-Security.xml', 'security<'],
      ['apiproxies/orders/apiproxy/targets/default.xml', 'inventory<'],
      ['apiproxies/gateway/apiproxy/policies/SC-Inventory.xml', 'inventory<'],
      ['apiproxies/orders/apiproxy/policies/FC-Security.xml', 'FC-Security"'],
      ['apiproxies/orders/apiproxy/targets/default.xml', 'default<'],
    ].map(async ([file, marker]) => {
      const symbol = await symbolIn(file, marker);
      return symbol && `${symbol.kind} ${symbol.name} ${symbol.definition}`;
    }),
  );
  assert.deepEqual(names, [
    'apiProxy orders true',
    'sharedFlow security true',
    'sharedFlow security false',
    'apiProxy inventory false',
    'apiProxy inventory false',
    undefined,
    undefined,
  ]);
});

test('renaming a shared flow updates its callers, deployments, and flow hooks', async () => {
  const rename = await renameAt(
    'sharedflows/security/sharedflowbundle/security.xml',
    'security"',
    'baseline',
  );
  assert.deepEqual(await describe(rename), [
    'sharedflows/security/sharedflowbundle/security.xml:1 bundle: security',
    'sharedflows/security/sharedflowbundle/security.xml:2 bundle: security',
    'apiproxies/orders/apiproxy/policies/FC-Security.xml:2 callers: security',
    'environments/test/deployments.json:3 configuration: security',
    'environments/test/flowhooks.json:2 configuration: security',
  ]);
  assert.deepEqual(relativeMoves(rename), [
    'sharedflows/security/sharedflowbundle/security.xml -> sharedflows/security/sharedflowbundle/baseline.xml',
    'sharedflows/security -> sharedflows/baseline',
  ]);
  assert.deepEqual(
    [...new Set(rename.changes.map(change => change.bundle))],
    ['security', 'orders', 'test'],
  );
});

test('renaming a proxy from a reference updates chaining and API products', async () => {
  const rename = await renameAt(
    'apiproxies/orders/apiproxy/targets/default.xml',
    'inventory<',
    'stock',
  );
  assert.deepEqual(await describe(rename), [
    'apiproxies/inventory-api/apiproxy/inventory.xml:1 bundle: inventory',
    'apiproxies/gateway/apiproxy/policies/SC-Inventory.xml:3 callers: inventory',
    'apiproxies/orders/apiproxy/targets/default.xml:3 callers: inventory',
    'environments/test/deployments.json:2 configuration: inventory',
    'tests/shop/products.json:2 configuration: inventory',
  ]);
  // The folder keeps its name, which differs from the proxy's
  assert.deepEqual(relativeMoves(rename), [
    'apiproxies/inventory-api/apiproxy/inventory.xml -> apiproxies/inventory-api/apiproxy/stock.xml',
  ]);
});

test('references need a check when another bundle has the same name', async () => {
  const rename = await renameAt(
    'sharedflows/security/sharedflowbundle/security.xml',
    'security"',
    'baseline',
    true,
  );
  assert.deepEqual(
    (await describe(rename)).map(change => change.split(' ')[1]),
    ['bundle:', 'bundle:', 'callers?:', 'configuration?:', 'configuration?:'],
  );
  await assert.rejects(
    renameAt(
      'apiproxies/orders/apiproxy/policies/FC-Security.xml',
      'security<',
      'baseline',
      true,
    ),
    /Several shared flows named "security" are in the workspace/,
  );
});

test('invalid and taken bundle names are refused', async () => {
  const refusals: [string, RegExp][] = [
    ['my flow', /Use only letters, digits, underscores, and hyphens/],
    ['security.v2', /Use only letters/],
    ['taken', /"taken" already exists/],
  ];
  for (const [name, message] of refusals) {
    await assert.rejects(
      renameAt(
        'sharedflows/security/sharedflowbundle/security.xml',
        'security"',
        name,
      ),
      (error: Error) => {
        assert.ok(error instanceof RenameError);
        assert.match(error.message, message);
        return true;
      },
    );
  }
  await assert.rejects(
    renameAt('apiproxies/orders/apiproxy/orders.xml', 'orders"', 'gateway'),
    /An API proxy named "gateway" already exists in the workspace/,
  );
});

test('keeping the name of a bundle changes nothing', async () => {
  assert.deepEqual(
    await renameAt(
      'apiproxies/orders/apiproxy/orders.xml',
      'orders"',
      'orders',
    ),
    { changes: [], moves: [] },
  );
});
