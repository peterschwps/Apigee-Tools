import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
import { after, before, test } from 'node:test';
import { version } from '../package.json';
import { run } from '../src/cli';
import { fixtureBundle, repositoryRoot, sharedFlowBundle } from './support';

let workspace: string;
let invalidPolicy: string;

async function capture(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(args, {
    out: line => out.push(line),
    err: line => err.push(line),
  });
  return { code, out, err };
}

before(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), 'apigee-tools-cli-'));
  const policies = path.join(workspace, 'errors', 'apiproxy', 'policies');
  await mkdir(policies, { recursive: true });
  invalidPolicy = path.join(policies, 'FC-Test.xml');
  await writeFile(
    invalidPolicy,
    '<FlowCallout name="FC-Test"\n  enabled="flase">\n  <SharedFlowBundle>s</SharedFlowBundle>\n</FlowCallout>\n',
  );
  const warnings = path.join(workspace, 'warnings', 'apiproxy', 'policies');
  await mkdir(warnings, { recursive: true });
  await writeFile(
    path.join(warnings, 'SA-Test.xml'),
    '<SpikeArrest name="SA-Test">\n  <Rate>10ps</Rate>\n  <UseEffectiveCount>false</UseEffectiveCount>\n</SpikeArrest>\n',
  );
  const bom = path.join(workspace, 'bom', 'apiproxy');
  await mkdir(path.join(bom, 'policies'), { recursive: true });
  await mkdir(path.join(bom, 'proxies'));
  await writeFile(
    path.join(bom, 'policies', 'SA-Bom.xml'),
    '\uFEFF<?xml version="1.0" encoding="UTF-8"?>\n<SpikeArrest name="SA-Bom"><Rate>10ps</Rate></SpikeArrest>\n',
  );
  await writeFile(
    path.join(bom, 'proxies', 'default.xml'),
    '\uFEFF<ProxyEndpoint name="default"><PreFlow><Request><Step><Name>SA-Bom</Name></Step></Request></PreFlow><HTTPProxyConnection><BasePath>/bom</BasePath></HTTPProxyConnection><RouteRule name="default"/></ProxyEndpoint>\n',
  );
  const ignoredDirectory = path.join(
    workspace,
    'errors',
    'node_modules',
    'pkg',
    'apiproxy',
    'policies',
  );
  await mkdir(ignoredDirectory, { recursive: true });
  await writeFile(
    path.join(ignoredDirectory, 'Bad.xml'),
    '<FlowCallout bogus="1"/>',
  );
});

after(() => rm(workspace, { recursive: true, force: true }));

test('cli exits 0 for clean fixture bundles', async () => {
  const result = await capture([fixtureBundle, sharedFlowBundle]);
  assert.equal(result.code, 0);
  assert.deepEqual(result.out, []);
  assert.match(result.err[0], /^1\d files checked: 0 errors, 0 warnings\.$/);
});

test('the sample shop reports exactly the findings its comments expect', async () => {
  const shop = path.join(repositoryRoot, 'test', 'sample-shop');
  const result = await capture([shop]);

  // A comment such as <!-- expect AX106, AX110: reason --> or, in scripts,
  // // expect apigee/rhino-const: reason expects the next line
  const expected: string[] = [];
  for (const file of await readdir(shop, { recursive: true })) {
    if (!/\.(?:xml|js)$/.test(file)) continue;
    const lines = (await readFile(path.join(shop, file), 'utf8')).split('\n');
    lines.forEach((line, index) => {
      const ids =
        /<!-- expect ((?:AX\d{3}[ ,]*)+)/.exec(line)?.[1] ??
        /^\s*\/\/ expect ([\w/, -]+?):/.exec(line)?.[1] ??
        '';
      for (const id of ids.split(/[ ,]+/).filter(Boolean)) {
        expected.push(`${path.join(shop, file)}:${index + 2} ${id}`);
      }
    });
  }
  const reported = result.out.map(line => {
    const [, file = '', row, id] =
      /^(.+):(\d+):\d+: \w+ (\S+) /.exec(line) ?? [];
    return `${path.resolve(file)}:${row} ${id}`;
  });
  assert.deepEqual(reported.sort(), expected.sort());
  assert.equal(new Set(reported.map(item => item.split(' ').at(-1))).size, 22);
  assert.equal(result.code, 1);
});

test('cli ignores a byte order mark, also in referenced policies', async () => {
  const result = await capture([path.join(workspace, 'bom')]);
  assert.deepEqual(result.out, []);
  assert.equal(result.err[0], '2 files checked: 0 errors, 0 warnings.');
  assert.equal(result.code, 0);
});

test('cli reports errors with line and column and exits 1', async () => {
  const result = await capture([path.join(workspace, 'errors')]);
  assert.equal(result.code, 1);
  assert.deepEqual(result.out, [
    `${path.relative(process.cwd(), invalidPolicy)}:2:12: error AX105 Expected one of: true, false. Did you mean "false"?`,
  ]);
  assert.equal(result.err[0], '1 file checked: 1 error, 0 warnings.');
});

test('cli reports warnings without failing', async () => {
  const result = await capture([path.join(workspace, 'warnings')]);
  assert.equal(result.code, 0);
  assert.match(result.out[0], /:3:22: warning AX110 /);
});

test('cli --ignore suppresses rules', async () => {
  const result = await capture([
    '--ignore',
    'ax105,AX110',
    path.join(workspace, 'errors'),
    path.join(workspace, 'warnings'),
  ]);
  assert.equal(result.code, 0);
  assert.deepEqual(result.out, []);
});

test('cli --only reports selected rules and derives the exit code from them', async () => {
  const both = [
    path.join(workspace, 'errors'),
    path.join(workspace, 'warnings'),
  ];
  const warnings = await capture(['--only', 'ax110', ...both]);
  assert.equal(warnings.code, 0);
  assert.deepEqual(
    warnings.out.map(line => line.split(' ')[2]),
    ['AX110'],
  );
  assert.equal(warnings.err[0], '2 files checked: 0 errors, 1 warning.');
  const repeated = await capture([
    '--only',
    'AX105',
    '--only',
    'AX110',
    ...both,
  ]);
  assert.equal(repeated.code, 1);
  assert.deepEqual(
    repeated.out.map(line => line.split(' ')[2]),
    ['AX105', 'AX110'],
  );
});

test('cli --ignore takes precedence over --only', async () => {
  const result = await capture([
    '--only',
    'AX105,AX110',
    '--ignore',
    'AX105',
    path.join(workspace, 'errors'),
  ]);
  assert.equal(result.code, 0);
  assert.deepEqual(result.out, []);
});

test('cli --only without rule IDs exits 2', async () => {
  const result = await capture(['--only', ' , ']);
  assert.equal(result.code, 2);
  assert.match(result.err[0], /^Provide at least one rule ID with --only\./);
});

test('cli lints an explicitly given file', async () => {
  assert.equal((await capture([invalidPolicy])).code, 1);
});

test('cli exits 2 for unreadable paths and invalid options', async () => {
  const missing = await capture([path.join(workspace, 'missing')]);
  assert.equal(missing.code, 2);
  assert.match(missing.err[0], /^Cannot read /);
  assert.equal((await capture(['--bogus'])).code, 2);
});

test('cli --help prints usage', async () => {
  const result = await capture(['--help']);
  assert.equal(result.code, 0);
  assert.match(result.out[0], /^Usage: apigee-tools/);
});

test('cli --version prints the package version', async () => {
  const result = await capture(['--version']);
  assert.equal(result.code, 0);
  assert.deepEqual(result.out, [version]);
});

test('cli process sets the exit code', () => {
  const cli = path.join(repositoryRoot, 'src', 'cli.ts');
  const clean = spawnSync(
    process.execPath,
    ['--import', 'tsx', cli, fixtureBundle],
    { cwd: repositoryRoot, encoding: 'utf8' },
  );
  const failing = spawnSync(
    process.execPath,
    ['--import', 'tsx', cli, path.join(workspace, 'errors')],
    { cwd: repositoryRoot, encoding: 'utf8' },
  );
  assert.deepEqual(
    [clean.status, failing.status],
    [0, 1],
    `${clean.stderr}${failing.stderr}`,
  );
  assert.match(failing.stdout, /error AX105/);
});
