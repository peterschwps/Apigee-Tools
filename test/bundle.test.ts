import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  bundlePolicyNames,
  lintBundleReferences,
  lintFile,
  manifestPolicyFixes,
} from '../src/bundle';
import type { TextEdit } from '../src/fixes';
import { classifyDocument } from '../src/linter';
import {
  fixtureBundle,
  policyFile,
  proxyFile,
  sharedFlowBundle,
  sharedFlowFile,
  sharedFlowManifest,
  sharedFlowPolicyFile,
  specs,
} from './support';

for (const bundle of [fixtureBundle, sharedFlowBundle]) {
  test(`fixture ${path.basename(bundle)} has no findings`, async () => {
    const files = (await readdir(bundle, { recursive: true }))
      .map(file => path.join(bundle, file))
      .filter(file => classifyDocument(file));
    assert.ok(files.length >= 4);
    for (const file of files) {
      const xml = await readFile(file, 'utf8');
      assert.deepEqual(
        await lintFile(xml, file, specs),
        [],
        path.relative(bundle, file),
      );
    }
  });
}

test('AX108 reports a step referencing a missing policy', async () => {
  const xml =
    '<ProxyEndpoint name="t"><PreFlow><Request><Step><Name>SA-Limit</Name></Step><Step><Name> Missing </Name></Step></Request></PreFlow></ProxyEndpoint>';
  const issues = await lintBundleReferences(xml, proxyFile);
  assert.deepEqual(
    issues.map(issue => [issue.rule, xml.slice(issue.start, issue.end)]),
    [['AX108', 'Missing']],
  );
});

test('AX109 warns about a resource missing from the bundle', async () => {
  const xml =
    '<OASValidation name="t"><OASResource>oas://missing.yaml</OASResource></OASValidation>';
  const issues = await lintBundleReferences(xml, policyFile);
  assert.deepEqual(
    issues.map(issue => [issue.rule, issue.severity]),
    [['AX109', 'warning']],
  );
});

test('bundle references are skipped outside a proxy bundle', async () => {
  const xml =
    '<ProxyEndpoint name="t"><PreFlow><Request><Step><Name>Missing</Name></Step></Request></PreFlow></ProxyEndpoint>';
  assert.deepEqual(
    await lintBundleReferences(
      xml,
      path.join(path.dirname(fixtureBundle), 'loose.xml'),
    ),
    [],
  );
});

test('AX108 reports a shared flow step referencing a missing policy', async () => {
  const xml =
    '<SharedFlow name="default"><Step><Name>SA-Shared</Name></Step><Step><Name>Missing</Name></Step></SharedFlow>';
  const issues = await lintBundleReferences(xml, sharedFlowFile);
  assert.deepEqual(
    issues.map(issue => [issue.rule, xml.slice(issue.start, issue.end)]),
    [['AX108', 'Missing']],
  );
});

test('AX109 resolves resources against the shared flow bundle', async () => {
  const present =
    '<OASValidation name="t"><OASResource>oas://shared.yaml</OASResource></OASValidation>';
  const missing =
    '<OASValidation name="t"><OASResource>oas://hello.yaml</OASResource></OASValidation>';
  assert.deepEqual(
    await lintBundleReferences(present, sharedFlowPolicyFile),
    [],
  );
  assert.deepEqual(
    (await lintBundleReferences(missing, sharedFlowPolicyFile)).map(
      issue => issue.rule,
    ),
    ['AX109'],
  );
});

test('AX111 reports a route rule referencing a missing target endpoint', async () => {
  const routes = ['default', 'missing', '{dynamic}'].map(
    target =>
      `<RouteRule name="${target}"><TargetEndpoint>${target}</TargetEndpoint></RouteRule>`,
  );
  const xml = `<ProxyEndpoint name="t">${routes.join('')}</ProxyEndpoint>`;
  const issues = await lintBundleReferences(xml, proxyFile);
  assert.deepEqual(
    issues.map(issue => [issue.rule, xml.slice(issue.start, issue.end)]),
    [['AX111', 'missing']],
  );
});

test('AX111 also accepts the file name of a target endpoint', async () => {
  // Apigee rejects such bundles on import, so the shared fixture cannot have one
  const root = await mkdtemp(path.join(tmpdir(), 'apigee-tools-targets-'));
  try {
    await mkdir(path.join(root, 'apiproxy', 'targets'), { recursive: true });
    await writeFile(
      path.join(root, 'apiproxy', 'targets', 'backend-v2.xml'),
      '<TargetEndpoint name="backend"/>',
    );
    const xml =
      '<ProxyEndpoint name="t"><RouteRule name="r"><TargetEndpoint>backend-v2</TargetEndpoint></RouteRule></ProxyEndpoint>';
    const file = path.join(root, 'apiproxy', 'proxies', 'default.xml');
    assert.deepEqual(await lintBundleReferences(xml, file), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('AX112 warns about manifest policies without a file and offers both fixes', async () => {
  const xml =
    '<APIProxy name="hello">\n  <Policies>\n    <Policy>SA-Limit</Policy>\n    <Policy>Missing</Policy>\n  </Policies>\n</APIProxy>';
  const issues = await lintBundleReferences(
    xml,
    path.join(fixtureBundle, 'hello.xml'),
  );
  assert.deepEqual(
    issues.map(issue => [
      issue.rule,
      issue.severity,
      xml.slice(issue.start, issue.end),
    ]),
    [['AX112', 'warning', 'Missing']],
  );
  const [{ remove, createFile }] = issues;
  assert.ok(remove);
  assert.equal(
    xml.slice(0, remove.start) + remove.text + xml.slice(remove.end),
    xml.replace('    <Policy>Missing</Policy>\n', ''),
  );
  assert.equal(createFile, path.join(fixtureBundle, 'policies', 'Missing.xml'));
});

test('AX112 removes only the element when it shares its line', async () => {
  const xml =
    '<SharedFlowBundle name="s"><Policies><Policy>SA-Shared</Policy><Policy>Gone</Policy></Policies></SharedFlowBundle>';
  const [issue, ...rest] = await lintBundleReferences(xml, sharedFlowManifest);
  assert.deepEqual([issue.rule, rest.length], ['AX112', 0]);
  assert.ok(issue.remove);
  assert.equal(
    xml.slice(0, issue.remove.start) + xml.slice(issue.remove.end),
    xml.replace('<Policy>Gone</Policy>', ''),
  );
});

const manifestFile = path.join(fixtureBundle, 'hello.xml');

/** Applies the edits of a fix, which never overlap, from the end backwards. */
function applyEdits(xml: string, edits: readonly TextEdit[]): string {
  return [...edits]
    .sort((a, b) => b.start - a.start)
    .reduce(
      (text, edit) =>
        text.slice(0, edit.start) + edit.text + text.slice(edit.end),
      xml,
    );
}

/** Returns the fixes offered with the cursor on the Policies opening tag. */
async function policiesTagFixes(
  xml: string,
  file = manifestFile,
): Promise<Map<string, string>> {
  const offset = xml.indexOf('<Policies') + 1;
  const fixes = await manifestPolicyFixes(xml, file, offset, offset);
  return new Map(fixes.map(fix => [fix.title, applyEdits(xml, fix.edits)]));
}

test('Sort policies alphabetically orders entries and keeps their comments', async () => {
  const xml = [
    '<APIProxy name="hello">',
    '  <Policies>',
    '    <!-- Security -->',
    '',
    '    <!-- apigee-tools disable=AX113 -->',
    '    <Policy>SA-Limit</Policy> <!-- keep -->',
    '    <Policy>RF-Fault</Policy>',
    '    <Policy>OAS-Validate</Policy>',
    '  </Policies>',
    '</APIProxy>',
  ].join('\n');
  const fixes = await policiesTagFixes(xml);
  assert.deepEqual([...fixes.keys()], ['Sort policies alphabetically']);
  assert.equal(
    fixes.get('Sort policies alphabetically'),
    [
      '<APIProxy name="hello">',
      '  <Policies>',
      '    <!-- Security -->',
      '',
      '    <Policy>OAS-Validate</Policy>',
      '    <Policy>RF-Fault</Policy>',
      '    <!-- apigee-tools disable=AX113 -->',
      '    <Policy>SA-Limit</Policy> <!-- keep -->',
      '  </Policies>',
      '</APIProxy>',
    ].join('\n'),
  );
});

test('Sort policies alphabetically keeps entries on one line and CRLF files intact', async () => {
  const inline =
    '<SharedFlowBundle name="s"><Policies><Policy>SA-Shared</Policy><Policy>OAS-Shared</Policy></Policies></SharedFlowBundle>';
  assert.equal(
    (await policiesTagFixes(inline, sharedFlowManifest)).get(
      'Sort policies alphabetically',
    ),
    inline.replace(
      '<Policy>SA-Shared</Policy><Policy>OAS-Shared</Policy>',
      '<Policy>OAS-Shared</Policy><Policy>SA-Shared</Policy>',
    ),
  );
  const crlf =
    '<APIProxy name="hello">\r\n  <Policies>\r\n    <Policy>SA-Limit</Policy>\r\n    <Policy>RF-Fault</Policy>\r\n    <Policy>OAS-Validate</Policy>\r\n  </Policies>\r\n</APIProxy>';
  assert.equal(
    (await policiesTagFixes(crlf)).get('Sort policies alphabetically'),
    crlf.replace(
      'SA-Limit</Policy>\r\n    <Policy>RF-Fault</Policy>\r\n    <Policy>OAS-Validate',
      'OAS-Validate</Policy>\r\n    <Policy>RF-Fault</Policy>\r\n    <Policy>SA-Limit',
    ),
  );
});

test('Sort policies alphabetically is not offered for a sorted list', async () => {
  const xml =
    '<APIProxy name="hello">\n  <Policies>\n    <Policy>oas-Validate</Policy>\n    <Policy>RF-Fault</Policy>\n  </Policies>\n</APIProxy>';
  assert.deepEqual(
    [...(await policiesTagFixes(xml)).keys()],
    ['Remove orphaned references', 'Add missing policies'],
  );
});

test('Policies tag fixes add, remove, and sort independently', async () => {
  const xml =
    '<APIProxy name="hello">\n  <Policies>\n    <Policy>SA-Limit</Policy>\n    <Policy>Gone</Policy>\n    <Policy>RF-Fault</Policy>\n  </Policies>\n</APIProxy>';
  const entries = (...names: string[]): string =>
    xml.replace(
      /(?<=<Policies>\n)[^]*(?=  <\/Policies>)/,
      names.map(name => `    <Policy>${name}</Policy>\n`).join(''),
    );
  assert.deepEqual(Object.fromEntries(await policiesTagFixes(xml)), {
    'Remove orphaned references': entries('SA-Limit', 'RF-Fault'),
    'Add missing policies': entries(
      'Gone',
      'OAS-Validate',
      'RF-Fault',
      'SA-Limit',
    ),
    'Sort policies alphabetically': entries('Gone', 'RF-Fault', 'SA-Limit'),
  });
  const offset = xml.indexOf('<Policy>SA-Limit');
  assert.deepEqual(
    await manifestPolicyFixes(xml, manifestFile, offset, offset),
    [],
  );
});

test('bundlePolicyNames lists sorted policy names of the containing bundle', async () => {
  assert.deepEqual(await bundlePolicyNames(proxyFile), [
    'OAS-Validate',
    'RF-Fault',
    'SA-Limit',
  ]);
  assert.deepEqual(await bundlePolicyNames(sharedFlowFile), [
    'OAS-Shared',
    'SA-Shared',
  ]);
  assert.deepEqual(
    await bundlePolicyNames(
      path.join(path.dirname(fixtureBundle), 'loose.xml'),
    ),
    [],
  );
});
