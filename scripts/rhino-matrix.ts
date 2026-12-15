// Runs scripts/rhino/features.js in Rhino 1.7.13 for every languageVersion of
// the JavaScript policy and writes data/javascript/rhino.json, which the
// JavaScript linter reads:
//
//   npx tsx scripts/rhino-matrix.ts
//
// Needs Java. The Rhino jar is downloaded from Maven Central into .cache/rhino
// and checked against its SHA-256 digest.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** How a feature test ended in one language version. */
type Status = 'ok' | 'wrong' | 'syntax' | 'error' | 'crash';

const root = path.resolve(__dirname, '..');
const harness = path.join(root, 'scripts', 'rhino', 'features.js');
const output = path.join(root, 'data', 'javascript', 'rhino.json');
const jarUrl =
  'https://repo1.maven.org/maven2/org/mozilla/rhino/1.7.13/rhino-1.7.13.jar';
const jarSha256 =
  '931dda33789d8e004ff5b5478ee3d6d224305de330c48266df7c3e49d52fc606';
const jarFile = path.join(root, '.cache', 'rhino', 'rhino-1.7.13.jar');

/** The policy's languageVersion values and Rhino's version numbers. */
const versions = {
  VERSION_DEFAULT: 0,
  VERSION_1_0: 100,
  VERSION_1_1: 110,
  VERSION_1_2: 120,
  VERSION_1_3: 130,
  VERSION_1_4: 140,
  VERSION_1_5: 150,
  VERSION_1_6: 160,
  VERSION_1_7: 170,
  VERSION_1_8: 180,
  VERSION_ES6: 200,
} as const;
type Version = keyof typeof versions;
const allVersions = Object.keys(versions) as Version[];

/**
 * Results where Apigee differs from the Rhino shell, found by running the
 * same file in JavaScript policies of an Apigee X organization. Apigee sets up
 * the built-in objects once for every language version, so ES2015 objects
 * stay missing even in VERSION_ES6, and E4X is available in every version.
 */
const apigee: {
  tests: string[];
  versions: Version[];
  status: Status;
  reason: string;
}[] = [
  {
    tests: [
      'Symbol',
      'Symbol.iterator',
      'Map',
      'Set',
      'WeakMap',
      'WeakSet',
      'ArrayBuffer and Uint8Array',
      'DataView',
      'Object.setPrototypeOf',
    ],
    versions: ['VERSION_1_8', 'VERSION_ES6'],
    status: 'error',
    reason: 'Missing in Apigee, although the Rhino shell has it.',
  },
  {
    tests: ['generator function', 'legacy generator (yield in function)'],
    versions: ['VERSION_ES6'],
    status: 'crash',
    reason:
      'Fails the policy with a ClassCastException (NativeGenerator to ES6Generator) that try/catch cannot handle.',
  },
  {
    tests: ['E4X XML constructor'],
    versions: [
      'VERSION_1_0',
      'VERSION_1_1',
      'VERSION_1_2',
      'VERSION_1_3',
      'VERSION_1_4',
      'VERSION_1_5',
    ],
    status: 'ok',
    reason: 'Available in Apigee, although the Rhino shell lacks it.',
  },
];

/** Downloads the Rhino jar unless the cache holds a verified copy. */
async function rhinoJar(): Promise<string> {
  const digest = (data: Buffer) =>
    createHash('sha256').update(data).digest('hex');
  try {
    if (digest(await readFile(jarFile)) === jarSha256) return jarFile;
  } catch {
    // Not downloaded yet
  }
  const response = await fetch(jarUrl);
  if (!response.ok) {
    throw new Error(`Downloading ${jarUrl} failed: ${response.status}`);
  }
  const data = Buffer.from(await response.arrayBuffer());
  if (digest(data) !== jarSha256) {
    throw new Error(`${jarUrl} does not match the expected SHA-256 digest.`);
  }
  await mkdir(path.dirname(jarFile), { recursive: true });
  await writeFile(jarFile, data);
  return jarFile;
}

/** Runs the harness in one language version and returns status by test. */
function run(jar: string, version: Version): Map<string, Status> {
  const lines = execFileSync(
    'java',
    ['-jar', jar, '-version', String(versions[version]), harness],
    { encoding: 'utf8' },
  ).split('\n');
  const results = new Map<string, Status>();
  for (const line of lines) {
    const [name, status] = line.split('\t');
    if (name && status) results.set(name, status as Status);
  }
  return results;
}

async function main(): Promise<void> {
  const jar = await rhinoJar();
  const tests: Record<string, Partial<Record<Version, Status>>> = {};
  for (const version of allVersions) {
    for (const [name, status] of run(jar, version)) {
      (tests[name] ??= {})[version] = status;
    }
  }
  for (const override of apigee) {
    for (const name of override.tests) {
      if (!tests[name]) throw new Error(`Unknown test in overrides: ${name}`);
      for (const version of override.versions) {
        tests[name][version] = override.status;
      }
    }
  }
  const data = {
    description:
      'Results of scripts/rhino/features.js in Rhino 1.7.13 per languageVersion of the JavaScript policy, with the differences Apigee X showed for the same tests applied. ok: works; wrong: runs with a wrong result; syntax: fails to compile, so the deployment fails; error: throws at runtime; crash: fails the policy at runtime.',
    engine: 'Rhino 1.7.13',
    versions,
    apigee: apigee.map(({ tests, versions, status, reason }) => ({
      tests,
      versions,
      status,
      reason,
    })),
    tests,
  };
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify(data, null, 2)}\n`);
  console.log(
    `Wrote ${path.relative(root, output)}: ${Object.keys(tests).length} tests in ${allVersions.length} language versions.`,
  );
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
