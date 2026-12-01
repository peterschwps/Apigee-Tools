// Values of key value map entries: what they hold, how they are formatted
// for reading, and the compact form in which they are saved.
import type { ValueFormat } from './protocol';
import { lineColumn, parseXml, rootElementName, type XmlNode } from './xml';

/** Apigee keeps values of at most 10 KB. */
export const maxValueBytes = 10 * 1024;

/** Apigee keeps keys of at most 2 KB. */
export const maxKeyBytes = 2 * 1024;

/** What the dashboard learns about a value. */
export type ValueInfo = {
  format: ValueFormat;
  /** A secret's value stays in the extension host. */
  secret: boolean;
  /** What is wrong with the value, such as invalid JSON. */
  problem?: { sign: 'warning' | 'error'; message: string };
  /** Short descriptions for the tooltip, such as "3 items". */
  facts: string[];
};

// JSON starts like an object or array; templates such as {host} do not
const jsonStart = /^\s*(?:\{\s*["}]|\[\s*[[\]{"\d\-tfn])/;
const xmlStart = /^\s*<(?:[A-Za-z_?]|!--)/;
const pemStart = /-----\s*BEGIN/;
const url = /^https?:\/\/\S+$/i;

// Names that usually hold secrets; formats like URLs never are one
const secretName =
  /secret|passw(?:or)?d|pwd|token|api[-_.]?key|private|credential/i;
const secretField = /"(?:private_key|client_secret|password|secret)"\s*:/;

/** Tells what a value holds and whether it looks like a secret. */
export function inspectValue(name: string, value: string): ValueInfo {
  const format = valueFormat(value);
  const info: ValueInfo = { format, secret: false, facts: [] };

  // Judge the content first, then the name of plain values
  switch (format) {
    case 'json': {
      const error = jsonError(value);
      if (error) info.problem = { sign: 'warning', message: error };
      info.secret = secretField.test(value) || secretName.test(name);
      break;
    }
    case 'privateKey':
    case 'jwt':
      info.secret = true;
      break;
    case 'list':
      info.facts.push(`${listItems(value).length} items`);
      break;
    case 'text':
      if (basicCredentials(value)) {
        info.facts.push('Base64-encoded user and password');
        info.secret = true;
      } else {
        info.secret = secretName.test(name);
      }
      break;
    case 'jwks':
      // Private keys carry their private exponent or scalar as "d"
      info.secret = /"d"\s*:/.test(value) || secretName.test(name);
      break;
    case 'pem':
      info.secret = secretName.test(name);
      break;
  }
  return info;
}

/** Recognizes the format of a value. */
export function valueFormat(value: string): ValueFormat {
  const text = value.trim();
  if (pemStart.test(text)) return pemFormat(text);
  if (jsonStart.test(text)) return jwks(text) ? 'jwks' : 'json';
  if (xmlStart.test(text) && !xmlError(text)) return 'xml';
  if (jwtHeader(text)) return 'jwt';

  // A list of URLs, such as CORS origins, is a list; a URL with a comma not
  const items = listItems(text);
  if (url.test(text)) {
    return items.length > 1 && items.every(item => url.test(item))
      ? 'list'
      : 'url';
  }
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return 'number';
  if (/^(?:true|false)$/i.test(text)) return 'boolean';
  return items.length > 1 ? 'list' : 'text';
}

/** Names the kind of the first PEM block. */
function pemFormat(text: string): ValueFormat {
  const label = /-----\s*BEGIN ?([A-Z0-9 ]*?) ?-----/.exec(text)?.[1] ?? '';
  if (label === 'CERTIFICATE' || label === 'TRUSTED CERTIFICATE') {
    return 'certificate';
  }
  if (/PRIVATE KEY$/.test(label)) return 'privateKey';
  if (/PUBLIC KEY$/.test(label)) return 'publicKey';
  return 'pem';
}

/** Returns whether valid JSON is a key set with a type for every key. */
function jwks(text: string): boolean {
  if (jsonError(text)) return false;
  const value = JSON.parse(text) as { keys?: unknown };
  return (
    Array.isArray(value.keys) &&
    value.keys.length > 0 &&
    value.keys.every(
      key => typeof key === 'object' && key !== null && 'kty' in key,
    )
  );
}

/** Returns the decoded header of a JWT, or nothing for other text. */
export function jwtHeader(text: string): Record<string, unknown> | undefined {
  if (!/^[\w-]{2,}\.[\w-]{2,}\.[\w-]*$/.test(text)) return undefined;
  try {
    const header = JSON.parse(
      Buffer.from(text.split('.')[0], 'base64url').toString('utf8'),
    ) as unknown;
    return typeof header === 'object' &&
      header !== null &&
      'alg' in header &&
      !Array.isArray(header)
      ? (header as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Splits a comma-separated list whose items hold no whitespace. */
function listItems(text: string): string[] {
  if (!text.includes(',') || /\n/.test(text)) return [];
  const items = text.split(',').map(item => item.trim());
  return items.every(item => item && !/\s/.test(item)) ? items : [];
}

/** Returns whether text is Base64 of printable `user:password`. */
function basicCredentials(text: string): boolean {
  if (!/^[A-Za-z0-9+/]{8,}={0,2}$/.test(text) || text.length % 4) return false;
  const decoded = Buffer.from(text, 'base64').toString('latin1');
  return /^[\x20-\x7e]+:[\x20-\x7e]+$/.test(decoded);
}

/**
 * Returns where JSON is invalid, as "Invalid JSON at line 3, column 5.", or
 * nothing for valid JSON. The message never quotes the value, which may be
 * a secret.
 */
export function jsonError(text: string): string | undefined {
  const offset = jsonErrorOffset(text);
  if (offset < 0) return undefined;
  const { line, column } = lineColumn(text, offset);
  return `Invalid JSON at line ${line}, column ${column}.`;
}

/**
 * Returns the offset of the first syntax error in JSON, or -1. A parser of
 * its own finds the place, which JSON.parse does not always name.
 */
function jsonErrorOffset(text: string): number {
  let at = 0;
  const fail = (): never => {
    throw at;
  };
  const space = () => {
    while (' \t\n\r'.includes(text[at] ?? '!')) at++;
  };
  const token = (pattern: RegExp) => {
    pattern.lastIndex = at;
    const match = pattern.exec(text);
    if (!match) fail();
    at = pattern.lastIndex;
  };
  const string = () =>
    token(/"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"/y);

  // Objects and arrays recurse; a list of members ends at its bracket
  const members = (close: string, member: () => void) => {
    at++;
    space();
    if (text[at] === close) {
      at++;
      return;
    }
    for (;;) {
      member();
      space();
      if (text[at] === close) {
        at++;
        return;
      }
      if (text[at] !== ',') fail();
      at++;
      space();
    }
  };
  const value = (): void => {
    space();
    switch (text[at]) {
      case '{':
        return members('}', () => {
          string();
          space();
          if (text[at] !== ':') fail();
          at++;
          value();
        });
      case '[':
        return members(']', value);
      case '"':
        return string();
      default:
        token(/-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y);
    }
  };
  try {
    value();
    space();
    if (at < text.length) fail();
    return -1;
  } catch (error) {
    // Nesting deeper than the stack allows is not JSON Apigee could use
    return typeof error === 'number' ? error : 0;
  }
}

/** Removes the whitespace between the tokens of JSON; strings stay as is. */
export function compactJson(text: string): string {
  let result = '';
  let inString = false;
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (inString) {
      result += char;
      if (char === '\\') result += text[++at] ?? '';
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      result += char;
    } else if (!' \t\n\r'.includes(char)) {
      result += char;
    }
  }
  return result;
}

/**
 * Formats valid JSON with one member per line. Only whitespace between
 * tokens changes, so numbers and strings stay exactly as written.
 */
export function formatJson(text: string, indent = '  '): string {
  const compact = compactJson(text);
  let result = '';
  let depth = 0;
  let inString = false;
  const newline = () => `\n${indent.repeat(depth)}`;
  for (let at = 0; at < compact.length; at++) {
    const char = compact[at];
    if (inString) {
      result += char;
      if (char === '\\') result += compact[++at] ?? '';
      else if (char === '"') inString = false;
      continue;
    }
    switch (char) {
      case '"':
        inString = true;
        result += char;
        break;
      case '{':
      case '[': {
        // Empty objects and arrays stay on one line
        const close = char === '{' ? '}' : ']';
        if (compact[at + 1] === close) {
          result += char + close;
          at++;
          break;
        }
        depth++;
        result += char + newline();
        break;
      }
      case '}':
      case ']':
        depth--;
        result += newline() + char;
        break;
      case ',':
        result += char + newline();
        break;
      case ':':
        result += ': ';
        break;
      default:
        result += char;
    }
  }
  return result;
}

/** Returns where XML is not well-formed, or nothing for valid XML. */
export function xmlError(text: string): string | undefined {
  const issue = parseXml(text).syntaxIssues[0];
  if (!issue) return undefined;
  const { line, column } = lineColumn(text, issue.start);
  return `Invalid XML at line ${line}, column ${column}: ${issue.message}`;
}

type XmlToken = {
  kind: 'open' | 'close' | 'empty' | 'text' | 'other';
  raw: string;
};

/** Splits well-formed XML into tags, text, and other markup. */
function xmlTokens(text: string): XmlToken[] {
  const pattern =
    /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<![^>]*>|<\/[^>]*>|<(?:[^>"']|"[^"]*"|'[^']*')*>|[^<]+/g;
  return [...text.matchAll(pattern)].map(([raw]) => {
    if (raw.startsWith('<![CDATA[') || !raw.startsWith('<')) {
      return { kind: 'text', raw };
    }
    if (raw.startsWith('</')) return { kind: 'close', raw };
    if (/^<[!?]/.test(raw)) return { kind: 'other', raw };
    return { kind: raw.endsWith('/>') ? 'empty' : 'open', raw };
  });
}

// Whitespace that the document itself declares significant stays
const preservesSpace = (text: string) =>
  /xml:space\s*=\s*["']preserve["']/.test(text);

/**
 * Removes whitespace between the tags of well-formed XML. Text that holds
 * more than whitespace stays, and so does a document that preserves space.
 */
export function compactXml(text: string): string {
  if (preservesSpace(text)) return text;
  return xmlTokens(text)
    .filter(token => token.kind !== 'text' || token.raw.trim())
    .map(token => token.raw)
    .join('');
}

/**
 * Formats well-formed XML with one element per line. An element with text
 * inside stays on one line, so that only whitespace between tags changes.
 */
export function formatXml(text: string, indent = '  '): string {
  if (preservesSpace(text)) return text;
  const tokens = xmlTokens(compactXml(text));
  const lines: string[] = [];
  let depth = 0;
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at];
    const pad = indent.repeat(depth);
    if (token.kind === 'close') {
      depth = Math.max(0, depth - 1);
      lines.push(indent.repeat(depth) + token.raw);
      continue;
    }
    if (token.kind !== 'open') {
      lines.push(pad + token.raw);
      continue;
    }

    // ponytail: scans to the closing tag for each element, quadratic in the
    // depth; fine for the 10 KB that Apigee allows per value
    const { end, text: hasText } = closingTag(tokens, at);
    if (end >= 0 && (hasText || end === at + 1)) {
      lines.push(
        pad +
          tokens
            .slice(at, end + 1)
            .map(part => part.raw)
            .join(''),
      );
      at = end;
    } else {
      lines.push(pad + token.raw);
      depth++;
    }
  }
  return lines.join('\n');
}

/** Finds the closing tag of an element and whether text sits directly in it. */
function closingTag(
  tokens: XmlToken[],
  open: number,
): { end: number; text: boolean } {
  let depth = 0;
  let text = false;
  for (let at = open + 1; at < tokens.length; at++) {
    const { kind } = tokens[at];
    if (kind === 'open') depth++;
    else if (kind === 'close') {
      if (!depth) return { end: at, text };
      depth--;
    } else if (kind === 'text' && !depth) text = true;
  }
  return { end: -1, text };
}

/** Says why `formatValue` cannot format a value. */
export function formatError(value: string): string {
  const text = value.trim();
  if (jsonStart.test(text)) return jsonError(text) ?? '';
  if (xmlStart.test(text)) return xmlError(text) ?? '';
  return 'Only JSON and XML values can be formatted.';
}

/**
 * Formats JSON or well-formed XML for reading, or returns nothing for other
 * values and invalid ones.
 */
export function formatValue(value: string, indent = '  '): string | undefined {
  const text = value.trim();
  if (jsonStart.test(text)) {
    return jsonError(text) ? undefined : formatJson(text, indent);
  }
  if (xmlStart.test(text) && !xmlError(text)) return formatXml(text, indent);
  return undefined;
}

/**
 * Turns the text of an editor into the value to save: line endings become
 * `\n`, line breaks at the end go, JSON and XML lose the whitespace between
 * tokens, and PEM loses its indentation. Invalid JSON is refused, and so is
 * invalid XML when it is meant to be XML: when it declares itself or
 * `previous` was XML. Other markup, such as HTML, is saved as text.
 */
export function normalizeValue(
  text: string,
  previous?: string,
): { value: string } | { error: string } {
  let value = text
    .replace(/^﻿/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n+$/, '');
  if (!value.trim()) return { error: 'A value cannot be empty.' };

  // Compact what parses, and refuse what is broken
  if (pemStart.test(value)) {
    value = value.replace(/^[ \t]+/gm, '');
  } else if (jsonStart.test(value)) {
    const error = jsonError(value);
    if (error) return { error };
    value = compactJson(value);
  } else if (xmlStart.test(value)) {
    const error = xmlError(value);
    const meantAsXml =
      /^\s*<\?xml/.test(value) ||
      (previous !== undefined && valueFormat(previous) === 'xml');
    if (error && meantAsXml) return { error };
    if (!error) value = compactXml(value.trim());
  }

  const size = Buffer.byteLength(value, 'utf8');
  if (size > maxValueBytes) {
    return {
      error: `The value has ${(size / 1024).toFixed(1)} KB; Apigee keeps at most 10 KB.`,
    };
  }
  return { value };
}

/**
 * Checks the name of a new entry against Apigee's naming rules. A slash is
 * refused although the API accepts it: such entries cannot be read or
 * deleted afterwards.
 */
export function entryNameError(
  name: string,
  existing: Iterable<string>,
): string | undefined {
  if (!name) return 'Enter a name.';
  if (name.includes('/')) return 'Names cannot contain a slash.';
  if (!/^[A-Za-z0-9 _.$-]+$/.test(name)) {
    return 'Use letters, digits, spaces, and _ - . $ only.';
  }
  if (Buffer.byteLength(name, 'utf8') > maxKeyBytes) {
    return 'Names can have at most 2 KB.';
  }
  for (const other of existing) {
    if (other === name) return `An entry named ${name} exists already.`;
  }
  return undefined;
}

/** Checks the name of a new map, as the Apigee console does. */
export function mapNameError(
  name: string,
  existing: Iterable<string>,
): string | undefined {
  if (!name) return 'Enter a name.';
  if (!/^[A-Za-z0-9-]+$/.test(name)) {
    return 'Use letters, digits, and hyphens only.';
  }
  if (name.length > 255) return 'Names can have at most 255 characters.';
  for (const other of existing) {
    if (other === name) return `A map named ${name} exists already.`;
  }
  return undefined;
}

/** What a KeyValueMapOperations policy does with its map. */
export type PolicyUse = {
  /** The policy's name. */
  policy: string;
  map: string;
  scope: 'organization' | 'environment' | 'apiproxy' | 'policy';
  /** The keys that its Get elements read; composite keys joined by `__`. */
  reads: string[];
  /** Whether a key is named only at runtime, by a variable. */
  dynamic: boolean;
  /** Whether the policy puts or deletes entries. */
  writes: boolean;
  /** Seconds for which the policy caches values; absent when set at runtime. */
  expiry?: number;
};

const scopes = ['organization', 'environment', 'apiproxy', 'policy'] as const;

/**
 * Reads what a KeyValueMapOperations policy does with its map, or returns
 * nothing for other policies and for maps named only at runtime. Without a
 * name, Apigee uses the map `kvmap`; without a scope, the environment's.
 */
export function policyUse(xml: string): PolicyUse | undefined {
  if (rootElementName(xml) !== 'KeyValueMapOperations') return undefined;
  const root = parseXml(xml).root;
  if (!root) return undefined;
  const attribute = (node: XmlNode, name: string) =>
    node.attributes.find(item => item.name === name)?.value;
  const child = (node: XmlNode, name: string) =>
    node.children.find(item => item.name === name);

  const mapName = child(root, 'MapName');
  if (mapName && attribute(mapName, 'ref') !== undefined) return undefined;
  const map =
    attribute(root, 'mapIdentifier') ?? mapName?.text?.value ?? 'kvmap';
  const scopeText = child(root, 'Scope')?.text?.value.toLowerCase();
  const scope =
    scopes.find(item => item === scopeText) ?? ('environment' as const);

  // A key with a variable among its parameters is known only at runtime
  let dynamic = false;
  let writes = false;
  const reads: string[] = [];
  const keyOf = (operation: XmlNode): string | undefined => {
    const parameters = (child(operation, 'Key')?.children ?? []).filter(
      item => item.name === 'Parameter',
    );
    if (
      !parameters.length ||
      parameters.some(item => attribute(item, 'ref') !== undefined)
    ) {
      dynamic = true;
      return undefined;
    }
    return parameters.map(item => item.text?.value ?? '').join('__');
  };
  for (const operation of root.children) {
    if (operation.name === 'Get') {
      const key = keyOf(operation);
      if (key !== undefined && !reads.includes(key)) reads.push(key);
    } else if (operation.name === 'Put' || operation.name === 'Delete') {
      writes = true;
      keyOf(operation);
    }
  }

  const expiryNode = child(root, 'ExpiryTimeInSecs');
  const expiryText = expiryNode?.text?.value;
  const expiry = !expiryNode
    ? 300
    : attribute(expiryNode, 'ref') === undefined &&
        expiryText &&
        /^-?\d+$/.test(expiryText)
      ? Number(expiryText)
      : undefined;
  return {
    policy: attribute(root, 'name') ?? '',
    map,
    scope,
    reads,
    dynamic,
    writes,
    ...(expiry !== undefined && { expiry }),
  };
}
