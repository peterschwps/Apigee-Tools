import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import policyVariableData from '../data/policy-variables.json';
import policyPrefixData from '../data/policy-prefixes.json';
import { readXml } from '../src/bundle';
import {
  planPolicyRename,
  policyNameAt,
  RenameError,
  variableNameOffsets,
  type PlannedRename,
  type RenameWorkspace,
} from '../src/rename';
import { lineColumn } from '../src/xml';

let root: string;
let proxy: string;
let sharedFlow: string;

// A proxy whose VerifyAPIKey policy is read by a shared flow's Quota policy
const files: Record<string, string> = {
  'shop/apiproxy/shop.xml':
    '<APIProxy name="shop">\n  <Policies>\n    <Policy>AM-Headers</Policy>\n    <Policy>VA-Key</Policy>\n    <Policy>EV-File</Policy>\n  </Policies>\n</APIProxy>\n',
  'shop/apiproxy/policies/VA-Key.xml':
    '<VerifyAPIKey name="VA-Key">\n  <DisplayName>VA-Key</DisplayName>\n  <APIKey ref="request.header.x-api-key"/>\n</VerifyAPIKey>\n',
  'shop/apiproxy/policies/AM-Headers.xml':
    '<AssignMessage name="AM-Headers">\n  <DisplayName>Set headers</DisplayName>\n  <Set>\n    <Headers>\n      <Header name="x-developer">{verifyapikey.VA-Key.developer.email}</Header>\n      <Header name="x-other">{verifyapikey.VA-Key-2.client_id}</Header>\n    </Headers>\n  </Set>\n</AssignMessage>\n',
  'shop/apiproxy/policies/EV-File.xml':
    '<ExtractVariables name="EV-Other">\n  <Source>request</Source>\n</ExtractVariables>\n',
  'shop/apiproxy/policies/Q-Product.xml':
    '<Quota name="Q-Product">\n  <UseQuotaConfigInAPIProduct stepName="VA-Key">\n    <DefaultConfig><Allow>10</Allow></DefaultConfig>\n  </UseQuotaConfigInAPIProduct>\n</Quota>\n',
  'shop/apiproxy/policies/RQ-Product.xml':
    '<ResetQuota name="RQ-Product">\n  <Quota name="Q-Product">\n    <Identifier name="_default"><Allow>1</Allow></Identifier>\n  </Quota>\n</ResetQuota>\n',
  'shop/apiproxy/proxies/default.xml':
    '<ProxyEndpoint name="default">\n  <PreFlow>\n    <Request>\n      <Step><Name>VA-Key</Name></Step>\n      <Step>\n        <Name>AM-Headers</Name>\n        <Condition>OAuthV2.VA-Key.failed != true</Condition>\n      </Step>\n      <Step><Name>EV-Other</Name></Step>\n    </Request>\n  </PreFlow>\n</ProxyEndpoint>\n',
  'shop/apiproxy/targets/default.xml':
    '<TargetEndpoint name="default">\n  <FaultRules>\n    <FaultRule name="key">\n      <Step><Name>VA-Key</Name></Step>\n    </FaultRule>\n  </FaultRules>\n</TargetEndpoint>\n',
  'shop/apiproxy/resources/jsc/log.js':
    "var id = context.getVariable('verifyapikey.VA-Key.client_id');\nvar other = context.getVariable('request.VA-Key');\n",
  'shop/apiproxy/resources/node/node_modules/lib/index.js':
    "context.getVariable('verifyapikey.VA-Key.client_id');\n",
  'quota/sharedflowbundle/quota.xml':
    '<SharedFlowBundle name="quota">\n  <Policies>\n    <Policy>Q-App</Policy>\n  </Policies>\n</SharedFlowBundle>\n',
  'quota/sharedflowbundle/policies/Q-App.xml':
    '<Quota name="Q-App">\n  <Allow countRef="verifyapikey.VA-Key.apiproduct.developer.quota.limit"/>\n</Quota>\n',
};

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'apigee-tools-rename-'));
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  proxy = path.join(root, 'shop', 'apiproxy');
  sharedFlow = path.join(root, 'quota', 'sharedflowbundle');
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A workspace that reads from disk, or the given unsaved text first. */
function workspaceOf(
  unsaved: Record<string, string> = {},
  bundleFiles = [
    path.join(sharedFlow, 'quota.xml'),
    path.join(sharedFlow, 'policies', 'Q-App.xml'),
  ],
): RenameWorkspace {
  return {
    read: async file => unsaved[file] ?? readXml(file),
    sharedFlowDescriptors: async () => [],
    policyFiles: async () => [],
    bundleFiles: async () => bundleFiles,
    proxyDescriptors: async () => [],
    configurationFiles: async () => [],
  };
}

/** Plans a rename from the first occurrence of a marker in a bundle file. */
async function renameAt(
  file: string,
  marker: string,
  newName: string,
  workspace = workspaceOf(),
): Promise<PlannedRename> {
  const xml = await workspace.read(file);
  const offset = xml.indexOf(marker);
  assert.ok(offset >= 0, `${marker} not in ${file}`);
  const kind = file.endsWith('shop.xml')
    ? 'apiProxy'
    : file.includes('policies')
      ? 'policy'
      : 'proxyEndpoint';
  const symbol = policyNameAt(xml, offset + 1, kind);
  assert.ok(symbol, `no policy name at ${marker}`);
  return planPolicyRename(symbol, file, newName, workspace);
}

/** Lists changes as `file:line group: replaced text`, relative to the root. */
async function describe(rename: PlannedRename): Promise<string[]> {
  return Promise.all(
    rename.changes.map(async change => {
      const text = await readFile(change.file, 'utf8');
      const offset = offsetOf(text, change.start.line, change.start.character);
      const end = offsetOf(text, change.end.line, change.end.character);
      const file = path.relative(root, change.file).replace(/\\/g, '/');
      return `${file}:${change.start.line + 1} ${change.group}: ${text.slice(offset, end)}`;
    }),
  );
}

function offsetOf(text: string, line: number, character: number): number {
  let offset = 0;
  for (let index = 0; index < line; index++) {
    offset = text.indexOf('\n', offset) + 1;
  }
  const result = offset + character;
  // Positions round-trip through the same line counting as places
  assert.equal(lineColumn(text, result).line, line + 1);
  return result;
}

test('every policy type is reviewed for flow variables with its name', () => {
  const reviewed = [
    ...Object.keys(policyVariableData.prefixes),
    ...policyVariableData.withoutVariables,
  ].sort();
  assert.deepEqual(reviewed, Object.keys(policyPrefixData.prefixes).sort());
});

test('variable names match after a prefix in any case and end at the name', () => {
  const text = [
    '{verifyapikey.VA-Key.client_id}',
    'OAuthV2.VA-Key.failed',
    "getVariable('VerifyAPIKey.VA-Key')",
    'verifyapikey.VA-Key-2.client_id',
    'verifyapikey.va-key.client_id',
    'xverifyapikey.VA-Key.client_id',
    'request.VA-Key',
  ].join('\n');
  const offsets = variableNameOffsets(
    text,
    ['verifyapikey', 'oauthV2'],
    'VA-Key',
  );
  assert.deepEqual(offsets, [
    text.indexOf('VA-Key.client_id}'),
    text.indexOf('VA-Key.failed'),
    text.indexOf("VA-Key')"),
  ]);
  assert.deepEqual(variableNameOffsets(text, [], 'VA-Key'), []);
  assert.deepEqual(
    variableNameOffsets(
      '{semanticcache.lookup.S.C.measure}',
      ['semanticcache.lookup'],
      'S.C',
    ),
    [22],
  );
});

test('a rename starts at a policy name, a step, or a manifest entry', async () => {
  const policy = files['shop/apiproxy/policies/VA-Key.xml'];
  const manifest = files['shop/apiproxy/shop.xml'];
  const flow = files['shop/apiproxy/proxies/default.xml'];
  const nameAt = (
    xml: string,
    marker: string,
    kind: 'policy' | 'apiProxy' | 'proxyEndpoint',
  ) => policyNameAt(xml, xml.indexOf(marker) + 1, kind)?.name;
  assert.equal(nameAt(policy, 'VA-Key"', 'policy'), 'VA-Key');
  assert.equal(nameAt(manifest, 'VA-Key<', 'apiProxy'), 'VA-Key');
  assert.equal(nameAt(flow, 'AM-Headers', 'proxyEndpoint'), 'AM-Headers');
  assert.equal(nameAt(policy, 'request.header', 'policy'), undefined);
  assert.equal(nameAt(manifest, 'shop', 'apiProxy'), undefined);
});

test('renaming a policy updates its file, references, and flow variables', async () => {
  const rename = await renameAt(
    path.join(proxy, 'proxies', 'default.xml'),
    'VA-Key</Name>',
    'VA-Client',
  );
  assert.deepEqual(await describe(rename), [
    'shop/apiproxy/policies/VA-Key.xml:1 policy: VA-Key',
    'shop/apiproxy/policies/VA-Key.xml:2 policy: VA-Key',
    'shop/apiproxy/shop.xml:4 references: VA-Key',
    'shop/apiproxy/proxies/default.xml:4 references: VA-Key',
    'shop/apiproxy/targets/default.xml:4 references: VA-Key',
    'shop/apiproxy/policies/Q-Product.xml:2 references: VA-Key',
    'quota/sharedflowbundle/policies/Q-App.xml:2 otherBundles: VA-Key',
    'shop/apiproxy/policies/AM-Headers.xml:5 variables: VA-Key',
    'shop/apiproxy/proxies/default.xml:7 variables: VA-Key',
    'shop/apiproxy/resources/jsc/log.js:1 variables: VA-Key',
  ]);
  assert.ok(rename.changes.every(change => change.text === 'VA-Client'));
  assert.deepEqual(
    [...new Set(rename.changes.map(change => change.bundle))],
    ['shop', 'quota'],
  );
  assert.deepEqual(rename.moves, [
    {
      from: path.join(proxy, 'policies', 'VA-Key.xml'),
      to: path.join(proxy, 'policies', 'VA-Client.xml'),
    },
  ]);
});

test('a manifest entry renames the policy file it lists', async () => {
  const rename = await renameAt(
    path.join(proxy, 'shop.xml'),
    'EV-File',
    'EV-Query',
  );
  assert.deepEqual(await describe(rename), [
    'shop/apiproxy/policies/EV-File.xml:1 policy: EV-Other',
    'shop/apiproxy/shop.xml:5 references: EV-File',
    'shop/apiproxy/proxies/default.xml:9 references: EV-Other',
  ]);
  assert.deepEqual(rename.moves, [
    {
      from: path.join(proxy, 'policies', 'EV-File.xml'),
      to: path.join(proxy, 'policies', 'EV-Query.xml'),
    },
  ]);
});

test('a rename updates policies that name the renamed policy', async () => {
  const rename = await renameAt(
    path.join(proxy, 'policies', 'Q-Product.xml'),
    'Q-Product',
    'Q-Daily',
  );
  assert.deepEqual(await describe(rename), [
    'shop/apiproxy/policies/Q-Product.xml:1 policy: Q-Product',
    'shop/apiproxy/policies/RQ-Product.xml:2 references: Q-Product',
  ]);
});

test('a display name that differs from the old name stays', async () => {
  const rename = await renameAt(
    path.join(proxy, 'policies', 'AM-Headers.xml'),
    'AM-Headers',
    'AM-Developer',
  );
  assert.deepEqual(await describe(rename), [
    'shop/apiproxy/policies/AM-Headers.xml:1 policy: AM-Headers',
    'shop/apiproxy/shop.xml:3 references: AM-Headers',
    'shop/apiproxy/proxies/default.xml:6 references: AM-Headers',
  ]);
});

test('a rename reads unsaved text through the workspace', async () => {
  const flow = path.join(proxy, 'proxies', 'default.xml');
  const unsaved = files['shop/apiproxy/proxies/default.xml'].replace(
    '<Step><Name>EV-Other</Name></Step>',
    '<Step><Name>AM-Headers</Name></Step>',
  );
  const rename = await renameAt(
    path.join(proxy, 'policies', 'AM-Headers.xml'),
    'AM-Headers',
    'AM-Developer',
    workspaceOf({ [flow]: unsaved }),
  );
  assert.deepEqual(
    rename.changes
      .filter(change => change.file === flow)
      .map(change => change.start.line + 1),
    [6, 9],
  );
});

test('keeping the name changes nothing', async () => {
  const rename = await renameAt(
    path.join(proxy, 'policies', 'VA-Key.xml'),
    'VA-Key',
    'VA-Key',
  );
  assert.deepEqual(rename, { changes: [], moves: [] });
});

test('invalid and taken names are refused', async () => {
  const policy = path.join(proxy, 'policies', 'VA-Key.xml');
  const refusals: [string, RegExp][] = [
    ['', /Enter a policy name/],
    [' VA', /cannot start or end with spaces/],
    ['VA/Key', /Use only letters/],
    ['AM-Headers', /policy named "AM-Headers" already exists/],
    ['ev-file', /file "policies\/EV-File.xml" already exists/],
  ];
  for (const [name, message] of refusals) {
    await assert.rejects(renameAt(policy, 'VA-Key', name), (error: Error) => {
      assert.ok(error instanceof RenameError);
      assert.match(error.message, message);
      return true;
    });
  }
});

test('a policy outside a bundle or without a file cannot be renamed', async () => {
  const symbol = {
    kind: 'policy' as const,
    name: 'Missing',
    start: 0,
    end: 7,
    definition: false,
  };
  await assert.rejects(
    planPolicyRename(
      symbol,
      path.join(proxy, 'proxies', 'default.xml'),
      'New',
      workspaceOf(),
    ),
    /Policy "Missing" was not found in this bundle/,
  );
  await assert.rejects(
    planPolicyRename(
      symbol,
      path.join(root, 'loose.xml'),
      'New',
      workspaceOf(),
    ),
    /Only policies inside an API proxy or shared flow bundle/,
  );
});
