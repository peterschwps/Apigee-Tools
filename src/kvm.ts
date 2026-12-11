// Values of key value map entries: what they hold, how they are formatted
// for reading, and the compact form in which they are saved.
import {
  createPrivateKey,
  createPublicKey,
  X509Certificate,
  type KeyObject,
} from 'node:crypto';
import type { ValueFormat } from './protocol';
import { lineColumn, parseXml, rootElementName, type XmlNode } from './xml';

/** Apigee keeps values of at most 10 KB. */
export const maxValueBytes = 10 * 1024;

/** Apigee keeps keys of at most 2 KB. */
export const maxKeyBytes = 2 * 1024;

/** What the dashboard learns about a value. */
export type ValueInfo = {
  format: ValueFormat;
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

/** Certificates this close to their end get a warning. */
const expiringDays = 30;
const day = 24 * 60 * 60 * 1000;

/** A date as YYYY-MM-DD. */
const dateOf = (time: number) => new Date(time).toISOString().slice(0, 10);

/**
 * Tells what a value holds. Certificates and tokens are judged by their
 * dates as of `now`.
 */
export function inspectValue(value: string, now = Date.now()): ValueInfo {
  const format = valueFormat(value);
  const info: ValueInfo = { format, facts: [] };
  switch (format) {
    case 'json': {
      const error = jsonError(value);
      if (error) info.problem = { sign: 'warning', message: error };
      break;
    }
    case 'jwt': {
      const expires = jwtInfo(value)?.expires;
      if (expires !== undefined) {
        info.facts.push(`Expires ${dateOf(expires)}`);
        if (expires < now) {
          info.problem = {
            sign: 'warning',
            message: `The token expired on ${dateOf(expires)}.`,
          };
        }
      }
      break;
    }
    case 'list':
      info.facts.push(`${listItems(value).length} items`);
      break;
    case 'text':
      if (basicCredentials(value)) {
        info.facts.push('Base64-encoded user and password');
      }
      break;
    case 'jwks': {
      const keys = jwksKeys(value);
      info.facts.push(
        `${keys.length} ${keys.length === 1 ? 'key' : 'keys'}${
          keys.some(key => key.kid)
            ? `: ${keys.map(key => key.kid ?? '?').join(', ')}`
            : ''
        }`,
      );
      break;
    }
    case 'certificate':
    case 'publicKey':
    case 'privateKey':
    case 'pem': {
      const pem = pemInfo(value);
      const { certificate, key } = pem;
      if (certificate) {
        info.facts.push(
          certificate.subject,
          `Valid until ${dateOf(certificate.validTo)}`,
        );
        const left = Math.ceil((certificate.validTo - now) / day);
        if (left < 0) {
          info.problem = {
            sign: 'error',
            message: `The certificate expired on ${dateOf(certificate.validTo)}.`,
          };
        } else if (left <= expiringDays) {
          info.problem = {
            sign: 'warning',
            message: `The certificate expires in ${left} ${left === 1 ? 'day' : 'days'}, on ${dateOf(certificate.validTo)}.`,
          };
        }
      }
      if (key) info.facts.push(key);
      // A broken layout counts first: it keeps the value from working at all
      if (pem.broken) {
        info.problem = {
          sign: 'warning',
          message:
            'The line breaks or headers of the PEM block are broken. Repair PEM in the editor fixes them.',
        };
      } else if (!certificate && !key && format !== 'pem') {
        info.problem = {
          sign: 'warning',
          message: 'The PEM block cannot be read.',
        };
      }
      break;
    }
  }
  return info;
}

/** What a PEM value holds, as Node's crypto reads it. */
export type PemInfo = {
  /** Whether the value reads only once its layout is repaired. */
  broken: boolean;
  certificate?: {
    subject: string;
    issuer: string;
    validFrom: number;
    validTo: number;
  };
  /** The kind and size of a key, such as "RSA 2048 bit". */
  key?: string;
};

/**
 * Rewrites PEM blocks in their standard layout: headers with a space, the
 * Base64 in lines of 64 characters, no indentation. Legacy blocks with
 * headers such as Proc-Type keep their layout.
 */
export function repairPem(text: string): string {
  return text
    .trim()
    .replace(
      /-----\s*BEGIN\s?([A-Z][A-Z0-9 ]*?)\s?-----([\s\S]*?)-----\s*END\s?[A-Z0-9 ]*?-----/g,
      (block, label: string, body: string) => {
        if (body.includes(':')) return block;
        const lines = body.replace(/\s+/g, '').match(/.{1,64}/g) ?? [];
        return [
          `-----BEGIN ${label}-----`,
          ...lines,
          `-----END ${label}-----`,
        ].join('\n');
      },
    )
    .replace(/(-----END [A-Z0-9 ]+-----)\s+(?=-----BEGIN)/g, '$1\n');
}

/** Reads a certificate or key; a broken layout is repaired to read it. */
export function pemInfo(text: string): PemInfo {
  const original = text.trim().replace(/\r\n?/g, '\n');
  const read = (pem: string): Omit<PemInfo, 'broken'> | undefined => {
    const label = /-----BEGIN ([A-Z0-9 ]+)-----/.exec(pem)?.[1] ?? '';
    try {
      if (/CERTIFICATE$/.test(label)) {
        const certificate = new X509Certificate(pem);
        return {
          certificate: {
            subject: certificate.subject.replace(/\n/g, ', '),
            issuer: certificate.issuer.replace(/\n/g, ', '),
            validFrom: Date.parse(certificate.validFrom),
            validTo: Date.parse(certificate.validTo),
          },
        };
      }
      if (/PRIVATE KEY$/.test(label))
        return { key: keyOf(createPrivateKey(pem)) };
      if (/PUBLIC KEY$/.test(label))
        return { key: keyOf(createPublicKey(pem)) };
    } catch (error) {
      // Encrypted keys need their passphrase, which Apigee has
      if (/PRIVATE KEY$/.test(label) && /passphrase/i.test(String(error))) {
        return { key: 'Encrypted' };
      }
    }
    return undefined;
  };
  // Indentation and a header without its space fail in Apigee, even where
  // Node reads them
  const misshapen =
    /^[ \t]+\S/m.test(original) || /-----\s*(?:BEGIN|END)[A-Z]/.test(original);
  const direct = misshapen ? undefined : read(original);
  if (direct) return { broken: false, ...direct };
  const repaired = read(repairPem(original));
  return repaired ? { broken: true, ...repaired } : { broken: misshapen };
}

/** The kind and size of a key, such as "RSA 2048 bit" or "EC prime256v1". */
function keyOf(key: KeyObject): string {
  const type = (key.asymmetricKeyType ?? 'unknown').toUpperCase();
  const details = key.asymmetricKeyDetails;
  if (details?.modulusLength) return `${type} ${details.modulusLength} bit`;
  return details?.namedCurve ? `${type} ${details.namedCurve}` : type;
}

/** The decoded parts of a JWT, with the expiry in milliseconds. */
export function jwtInfo(text: string):
  | {
      header: Record<string, unknown>;
      payload?: Record<string, unknown>;
      expires?: number;
    }
  | undefined {
  const value = text.trim();
  const header = jwtHeader(value);
  if (!header) return undefined;
  try {
    const payload = JSON.parse(
      Buffer.from(value.split('.')[1], 'base64url').toString('utf8'),
    ) as unknown;
    if (typeof payload !== 'object' || payload === null) return { header };
    const claims = payload as Record<string, unknown>;
    return {
      header,
      payload: claims,
      ...(typeof claims.exp === 'number' && { expires: claims.exp * 1000 }),
    };
  } catch {
    return { header };
  }
}

/** The keys of a JWKS by their id, type, algorithm, and use. */
export function jwksKeys(
  text: string,
): { kid?: string; kty?: string; alg?: string; use?: string }[] {
  try {
    const keys = (JSON.parse(text) as { keys?: unknown }).keys;
    if (!Array.isArray(keys)) return [];
    const field = (key: unknown, name: string) => {
      const item = (key as Record<string, unknown>)[name];
      return typeof item === 'string' ? item : undefined;
    };
    return keys.map(key => ({
      kid: field(key, 'kid'),
      kty: field(key, 'kty'),
      alg: field(key, 'alg'),
      use: field(key, 'use'),
    }));
  } catch {
    return [];
  }
}

/**
 * Describes a certificate, key, or JWKS for a hover, in Markdown; other
 * values have no description.
 */
export function describeValue(
  value: string,
  now = Date.now(),
): string | undefined {
  const format = valueFormat(value);
  const lines: string[] = [];
  if (format === 'jwks') {
    const keys = jwksKeys(value);
    lines.push(
      `**JWKS** with ${keys.length} ${keys.length === 1 ? 'key' : 'keys'}`,
    );
    lines.push(
      keys
        .map(
          key =>
            `- ${[key.kid ?? 'no kid', key.kty, key.alg, key.use].filter(Boolean).join(', ')}`,
        )
        .join('\n'),
    );
    return lines.join('\n\n');
  }
  if (!['certificate', 'publicKey', 'privateKey', 'pem'].includes(format)) {
    return undefined;
  }
  const pem = pemInfo(value);
  const titles: Partial<Record<ValueFormat, string>> = {
    certificate: 'Certificate',
    publicKey: 'Public Key',
    privateKey: 'Private Key',
  };
  lines.push(
    `**${titles[format] ?? 'PEM'}**${pem.broken ? ' (layout broken)' : ''}`,
  );
  if (pem.certificate) {
    const { subject, issuer, validFrom, validTo } = pem.certificate;
    const left = Math.ceil((validTo - now) / day);
    lines.push(
      `Subject: ${subject}`,
      `Issuer: ${issuer}`,
      `Valid from ${dateOf(validFrom)} until ${dateOf(validTo)} (${
        left < 0 ? `expired ${-left} days ago` : `${left} days left`
      })`,
    );
  }
  if (pem.key) lines.push(`Key: ${pem.key}`);
  return lines.join('\n\n');
}

/** The language of editors that show a comma-separated list. */
export const listLanguage = 'apigee-kvm-list';

/** The language of editors that show a JWT. */
export const jwtLanguage = 'apigee-kvm-jwt';

/**
 * The language that shows a value best. Lists and JWTs have their own, whose
 * colors set their parts apart and whose hovers open below the text.
 */
export function languageOf(text: string): string {
  const format = valueFormat(text);
  if (format === 'json' || format === 'jwks') return 'json';
  if (format === 'list') return listLanguage;
  if (format === 'jwt') return jwtLanguage;
  return format === 'xml' ? 'xml' : 'plaintext';
}

/** A hover: Markdown and the part of the value it is about. */
export type ValueHover = { text: string; start: number; end: number };

/**
 * Describes what lies at `offset` in a value: the part of a JWT, the item of
 * a list, or the whole certificate, key, or JWKS.
 */
export function hoverAt(
  value: string,
  offset: number,
  now = Date.now(),
): ValueHover | undefined {
  const start = value.length - value.trimStart().length;
  const end = value.trimEnd().length;
  if (offset < start || offset > end) return undefined;
  const text = value.slice(start, end);
  const format = valueFormat(text);
  if (format === 'jwt') return jwtHover(text, offset - start, start, now);
  if (format === 'list') {
    const items = listParts(text);
    const index = items.findIndex(item => offset - start <= item.end);
    const item = items[index];
    const lines = [
      `**List** with ${items.length} items`,
      items
        .map(
          ({ text: name }, position) =>
            `${position + 1}. ${position === index ? `**${name}**` : name}`,
        )
        .join('\n'),
    ];
    return {
      text: lines.join('\n\n'),
      start: start + item.start,
      end: start + item.end,
    };
  }
  const description = describeValue(text, now);
  return description ? { text: description, start, end } : undefined;
}

/** The hover of the header, payload, or signature of a JWT. */
function jwtHover(
  token: string,
  offset: number,
  base: number,
  now: number,
): ValueHover | undefined {
  const info = jwtInfo(token);
  if (!info) return undefined;
  const [header, payload] = token.split('.');
  const parts = [
    { start: 0, end: header.length },
    { start: header.length + 1, end: header.length + 1 + payload.length },
    { start: header.length + payload.length + 2, end: token.length },
  ];
  const index = parts.findIndex(part => offset <= part.end);
  const lines: string[] = [];
  if (index === 0) lines.push('**JWT Header**', fence(info.header));
  if (index === 1) {
    lines.push('**JWT Payload**');
    if (info.expires !== undefined) {
      lines.push(
        `${info.expires < now ? 'Expired' : 'Expires'} ${new Date(info.expires).toISOString().replace('.000Z', 'Z')}`,
      );
    }
    lines.push(info.payload ? fence(info.payload) : 'Not JSON.');
  }
  if (index === 2) {
    const alg = typeof info.header.alg === 'string' ? info.header.alg : '';
    lines.push(
      '**JWT Signature**',
      `${alg ? `Signed with ${alg}. ` : ''}The signature is not checked.`,
    );
  }
  return {
    text: lines.join('\n\n'),
    start: base + parts[index].start,
    end: base + parts[index].end,
  };
}

/** The items of a comma-separated text, with where each one starts and ends. */
export function listParts(
  text: string,
): { text: string; start: number; end: number }[] {
  const parts: { text: string; start: number; end: number }[] = [];
  let start = 0;
  for (const raw of text.split(',')) {
    const lead = raw.length - raw.trimStart().length;
    const item = raw.trim();
    parts.push({
      text: item,
      start: start + lead,
      end: start + lead + item.length,
    });
    start += raw.length + 1;
  }
  return parts;
}

/** Empty and repeated items of a list, which its editor warns about. */
export function listProblems(
  text: string,
): { start: number; end: number; message: string }[] {
  const seen = new Set<string>();
  return listParts(text.trimEnd()).flatMap(item => {
    if (!item.text) {
      return [
        {
          start: Math.max(item.start - 1, 0),
          end: item.start + 1,
          message: 'Empty item.',
        },
      ];
    }
    if (seen.has(item.text)) {
      const { start, end } = item;
      return [{ start, end, message: `${item.text} is in the list twice.` }];
    }
    seen.add(item.text);
    return [];
  });
}

/** A JSON object as a Markdown code block. */
const fence = (value: unknown) =>
  `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;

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
  /**
   * The keys that its Get elements read, composite keys joined by `__`;
   * keys named by a variable are left out.
   */
  reads: string[];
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
  const reads: string[] = [];
  for (const operation of root.children) {
    if (operation.name !== 'Get') continue;
    const parameters = (child(operation, 'Key')?.children ?? []).filter(
      item => item.name === 'Parameter',
    );
    if (
      !parameters.length ||
      parameters.some(item => attribute(item, 'ref') !== undefined)
    ) {
      continue;
    }
    const key = parameters.map(item => item.text?.value ?? '').join('__');
    if (!reads.includes(key)) reads.push(key);
  }
  return { policy: attribute(root, 'name') ?? '', map, scope, reads };
}

/** An entry as apigeecli exports it. */
type FileEntry = { name: string; value: string };

/** Writes entries as apigeecli exports them, sorted by name. */
export function exportFile(entries: readonly FileEntry[]): string {
  const sorted = [...entries]
    .map(({ name, value }) => ({ name, value }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return `${JSON.stringify({ keyValueEntries: sorted }, null, 2)}\n`;
}

/**
 * Reads a file to import: `{"keyValueEntries": [...]}` as apigeecli exports
 * it, or a list of `{"name", "value"}`. Names that Apigee cannot read back,
 * duplicates, and values above 10 KB are refused.
 */
export function parseImport(
  text: string,
): { entries: FileEntry[] } | { error: string } {
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    return { error: 'The file is not JSON.' };
  }
  const list = Array.isArray(data)
    ? data
    : (data as { keyValueEntries?: unknown } | null)?.keyValueEntries;
  if (!Array.isArray(list)) {
    return {
      error:
        'Expected {"keyValueEntries": [...]}, as apigeecli exports it, or a list of entries.',
    };
  }
  const entries: FileEntry[] = [];
  const names = new Set<string>();
  for (const [index, item] of list.entries()) {
    const { name, value } = (item ?? {}) as Partial<Record<string, unknown>>;
    if (typeof name !== 'string' || typeof value !== 'string') {
      return {
        error: `Entry ${index + 1} needs a name and a value, both as text.`,
      };
    }
    if (!name || name.includes('/')) {
      return { error: `Entry ${index + 1} has no name Apigee can read back.` };
    }
    if (names.has(name)) return { error: `${name} appears twice.` };
    if (Buffer.byteLength(value, 'utf8') > maxValueBytes) {
      return { error: `The value of ${name} has more than 10 KB.` };
    }
    names.add(name);
    entries.push({ name, value });
  }
  return { entries };
}
