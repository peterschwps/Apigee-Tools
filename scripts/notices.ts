import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const metafiles = [
  'dist/meta-node.json',
  'dist/meta-eslint.json',
  'dist/meta-typescript.json',
  'dist/meta-webview.json',
];
const licenseFile = /^(?:licen[cs]e|notice)/i;
const rule = '='.repeat(78);
const mitLicense = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/**
 * Writes `dist/ThirdPartyNotices.txt` for the packages that esbuild bundled:
 * one line per package, then each distinct license or notice text once.
 */
async function main(): Promise<void> {
  // The package directories behind the bundled inputs
  const directories = new Set<string>();
  for (const metafile of metafiles) {
    const { inputs } = JSON.parse(
      await readFile(path.join(root, metafile), 'utf8'),
    ) as { inputs: Record<string, unknown> };
    for (const input of Object.keys(inputs)) {
      // A file that a package's browser field disables adds no code
      if (input.startsWith('(disabled):')) continue;
      const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
      if (match) directories.add(match[1]);
    }
  }

  // List each package and group the license texts by content
  const packages: string[] = [];
  const texts = new Map<string, string[]>();
  for (const directory of [...directories].sort()) {
    const { name, version, license, licenses } = JSON.parse(
      await readFile(path.join(root, directory, 'package.json'), 'utf8'),
    ) as {
      name: string;
      version: string;
      license?: string | { type?: string };
      licenses?: { type?: string }[];
    };
    const type =
      typeof license === 'string'
        ? license
        : (license?.type ??
          licenses?.map(item => item.type).join(' OR ') ??
          'UNKNOWN');
    packages.push(`${name} ${version} (${type})`);
    const entries = await readdir(path.join(root, directory), {
      withFileTypes: true,
    });
    const files = entries.filter(
      entry => entry.isFile() && licenseFile.test(entry.name),
    );
    if (!files.length) {
      // Some packages keep their license in a section of the README
      const readme = entries.find(
        entry => entry.isFile() && /^readme(?:\.md)?$/i.test(entry.name),
      );
      const text =
        readme &&
        licenseSection(
          await readFile(path.join(root, directory, readme.name), 'utf8'),
        );
      if (!text) {
        throw new Error(
          `${name} ${version} has no license file in ${directory}.`,
        );
      }
      // A section that only links the MIT License gets its text
      const full =
        type === 'MIT' && !/Permission is hereby granted/i.test(text)
          ? `${text}\n\n${mitLicense}`
          : text;
      texts.set(full, [...(texts.get(full) ?? []), name]);
      continue;
    }
    for (const entry of files) {
      const text = (
        await readFile(path.join(root, directory, entry.name), 'utf8')
      )
        .replace(/^\uFEFF/, '')
        .trim();
      texts.set(text, [...(texts.get(text) ?? []), name]);
    }
  }

  const sections = [...texts].map(
    ([text, names]) => `${rule}\n${names.join(', ')}\n${rule}\n\n${text}\n`,
  );
  await writeFile(
    path.join(root, 'dist', 'ThirdPartyNotices.txt'),
    [
      'Apigee Tools includes the following third-party software:',
      '',
      ...packages,
      '',
      ...sections,
    ].join('\n'),
  );
}

/**
 * Returns the text of a Markdown "License" section, without its heading;
 * both `## License` and underlined headings count.
 */
function licenseSection(markdown: string): string | undefined {
  const lines = markdown.split(/\r?\n/);
  const underline = (line = '') => /^(?:=+|-+)\s*$/.test(line);
  const isHeading = (index: number) =>
    /^#{1,6}\s/.test(lines[index]) ||
    (lines[index].trim() !== '' && underline(lines[index + 1]));
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const atx = /^#{1,6}\s+licen[cs]e\b/i.test(line);
    const setext = /^licen[cs]e\b/i.test(line) && underline(lines[index + 1]);
    if (!atx && !setext) continue;
    const start = index + (atx ? 1 : 2);
    let end = start;
    while (end < lines.length && !isHeading(end)) end++;
    const text = lines.slice(start, end).join('\n').trim();
    return text || undefined;
  }
  return undefined;
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
