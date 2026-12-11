import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  compactJson,
  compactXml,
  entryNameError,
  formatJson,
  formatValue,
  formatXml,
  inspectValue,
  jsonError,
  mapNameError,
  normalizeValue,
  describeValue,
  hoverAt,
  languageOf,
  listProblems,
  exportFile,
  parseImport,
  pemInfo,
  policyUse,
  repairPem,
  valueFormat,
} from '../src/kvm';

const jwt = [
  Buffer.from('{"alg":"RS256","typ":"JWT"}').toString('base64url'),
  Buffer.from('{"sub":"shop","exp":1893456000}').toString('base64url'),
  'c2lnbmF0dXJl',
].join('.');

test('values are recognized by their content', () => {
  const cases: [string, string][] = [
    ['{"limits":{"maxItems":50}}', 'json'],
    [' [1, 2]', 'json'],
    ['{"keys":[{"kty":"RSA","kid":"a","n":"x","e":"AQAB"}]}', 'jwks'],
    ['<config><mode>live</mode></config>', 'xml'],
    ['<?xml version="1.0"?><a/>', 'xml'],
    [
      '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
      'certificate',
    ],
    ['-----BEGINCERTIFICATE----- MIIB -----ENDCERTIFICATE-----', 'certificate'],
    ['-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----', 'publicKey'],
    [
      '-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----',
      'privateKey',
    ],
    [
      '-----BEGIN CERTIFICATE REQUEST-----\nMIIB\n-----END CERTIFICATE REQUEST-----',
      'pem',
    ],
    [jwt, 'jwt'],
    ['https://payments.example.com/v2', 'url'],
    ['10.0.0.0/8, 192.168.1.10/32', 'list'],
    ['https://a.example.com,https://b.example.com', 'list'],
    ['50', 'number'],
    ['-1.5', 'number'],
    ['true', 'boolean'],
    ['FALSE', 'boolean'],
    ['plain text', 'text'],
    ['line one\nline two', 'text'],
    ['{request.header.host}', 'text'],
    ['[DEBUG] started', 'text'],
    ['<br> is HTML', 'text'],
    ['api.example.com', 'text'],
  ];
  for (const [value, format] of cases) {
    assert.equal(valueFormat(value), format, value);
  }
});

test('broken JSON is still JSON, with a place but without the value', () => {
  const info = inspectValue('{\n  "secret": "s3cr3t",\n}');
  assert.equal(info.format, 'json');
  assert.deepEqual(info.problem, {
    sign: 'warning',
    message: 'Invalid JSON at line 3, column 1.',
  });
  assert.equal(jsonError('{"a":1,}'), 'Invalid JSON at line 1, column 8.');
  assert.equal(jsonError('[1, 2'), 'Invalid JSON at line 1, column 6.');
  assert.equal(jsonError('{"a":01}'), 'Invalid JSON at line 1, column 7.');
  assert.equal(
    jsonError('{"a":"\u0001"}'),
    'Invalid JSON at line 1, column 6.',
  );
  assert.equal(jsonError('{"a":[1,{"b":null}],"c":-0.5e+3}'), undefined);
});

test('lists and Base64 credentials say what they hold', () => {
  assert.deepEqual(inspectValue('a.com,b.com,c.com').facts, ['3 items']);
  assert.deepEqual(inspectValue('c2hvcDpzM2NyM3Q=').facts, [
    'Base64-encoded user and password',
  ]);
});

test('compact JSON keeps strings and numbers exactly', () => {
  const value =
    '{\n  "a": "b \\" c ",\n  "n": 12345678901234567890,\n  "e": 1.0e10,\n  "s": "  "\n}';
  assert.equal(
    compactJson(value),
    '{"a":"b \\" c ","n":12345678901234567890,"e":1.0e10,"s":"  "}',
  );
});

test('formatted JSON has one member per line and compacts back', () => {
  const value =
    '{"limits":{"maxItems":50,"tags":["a","b"]},"empty":{},"list":[]}';
  const formatted = formatJson(value);
  assert.equal(
    formatted,
    [
      '{',
      '  "limits": {',
      '    "maxItems": 50,',
      '    "tags": [',
      '      "a",',
      '      "b"',
      '    ]',
      '  },',
      '  "empty": {},',
      '  "list": []',
      '}',
    ].join('\n'),
  );
  assert.equal(formatJson(formatted), formatted);
  assert.equal(compactJson(formatted), value);
  assert.equal(formatJson('[1,2]', '\t'), '[\n\t1,\n\t2\n]');
});

test('compact XML drops whitespace between tags only', () => {
  const value =
    '<?xml version="1.0"?>\n<a x="1 > 2">\n  <b> x y </b>\n  <c/>\n  <!-- note -->\n  <d><![CDATA[ <raw> ]]></d>\n</a>\n';
  const compact =
    '<?xml version="1.0"?><a x="1 > 2"><b> x y </b><c/><!-- note --><d><![CDATA[ <raw> ]]></d></a>';
  assert.equal(compactXml(value), compact);
  assert.equal(
    formatXml(value),
    [
      '<?xml version="1.0"?>',
      '<a x="1 > 2">',
      '  <b> x y </b>',
      '  <c/>',
      '  <!-- note -->',
      '  <d><![CDATA[ <raw> ]]></d>',
      '</a>',
    ].join('\n'),
  );
  assert.equal(compactXml(formatXml(value)), compact);
});

test('XML with text beside elements stays on one line', () => {
  const value = '<p><s>Hello <b>World</b></s><e></e></p>';
  assert.equal(
    formatXml(value),
    ['<p>', '  <s>Hello <b>World</b></s>', '  <e></e>', '</p>'].join('\n'),
  );
  const preserved = '<a xml:space="preserve">\n  <b/>\n</a>';
  assert.equal(compactXml(preserved), preserved);
  assert.equal(formatXml(preserved), preserved);
});

test('only JSON and well-formed XML can be formatted', () => {
  assert.equal(formatValue('{"a":1}'), '{\n  "a": 1\n}');
  assert.equal(formatValue('<a><b/></a>'), '<a>\n  <b/>\n</a>');
  assert.equal(formatValue('{"a":}'), undefined);
  assert.equal(formatValue('<a><b></a>'), undefined);
  assert.equal(formatValue('true'), undefined);
});

test('saved values are compact and end without a line break', () => {
  assert.deepEqual(normalizeValue('{\r\n  "a": "b c"\r\n}\r\n\r\n'), {
    value: '{"a":"b c"}',
  });
  assert.deepEqual(normalizeValue('<a>\n  <b>x</b>\n</a>\n'), {
    value: '<a><b>x</b></a>',
  });
  assert.deepEqual(normalizeValue('line one\r\nline two\n'), {
    value: 'line one\nline two',
  });
  assert.deepEqual(
    normalizeValue(
      '  -----BEGIN PUBLIC KEY-----\n  MIIB\n  -----END PUBLIC KEY-----\n',
    ),
    { value: '-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----' },
  );
  assert.deepEqual(normalizeValue('  \n'), {
    error: 'A value cannot be empty.',
  });
});

test('values Apigee cannot keep are refused', () => {
  assert.deepEqual(normalizeValue('{\n  "a": 1,\n}'), {
    error: 'Invalid JSON at line 3, column 1.',
  });
  const declared = normalizeValue('<?xml version="1.0"?><a><b></a>');
  assert.match(
    'error' in declared ? declared.error : '',
    /^Invalid XML at line 1/,
  );
  const broken = normalizeValue('<a><b></a>', '<a><b/></a>');
  assert.ok('error' in broken);

  // Markup that never was XML, such as HTML, is saved as text
  assert.deepEqual(normalizeValue('<p>Hello<br></p>'), {
    value: '<p>Hello<br></p>',
  });

  // At most 10 KB
  const result = normalizeValue('x'.repeat(10 * 1024 + 1));
  assert.deepEqual(result, {
    error: 'The value has 10.0 KB; Apigee keeps at most 10 KB.',
  });
  assert.deepEqual(normalizeValue('x'.repeat(10 * 1024)), {
    value: 'x'.repeat(10 * 1024),
  });
});

test('entry and map names follow the naming rules', () => {
  assert.equal(entryNameError('feature.new-checkout', ['other']), undefined);
  assert.equal(entryNameError('price $ net_2', []), undefined);
  assert.equal(entryNameError('', []), 'Enter a name.');
  assert.equal(entryNameError('a/b', []), 'Names cannot contain a slash.');
  assert.equal(
    entryNameError('a:b', []),
    'Use letters, digits, spaces, and _ - . $ only.',
  );
  assert.equal(
    entryNameError('x'.repeat(2049), []),
    'Names can have at most 2 KB.',
  );
  assert.equal(
    entryNameError('flag', ['flag']),
    'An entry named flag exists already.',
  );
  assert.equal(mapNameError('shop-settings', []), undefined);
  assert.equal(
    mapNameError('shop settings', []),
    'Use letters, digits, and hyphens only.',
  );
  assert.equal(
    mapNameError('shop', ['shop']),
    'A map named shop exists already.',
  );
});

test('a policy tells which map and keys it reads', () => {
  assert.deepEqual(
    policyUse(`<?xml version="1.0"?>
<KeyValueMapOperations name="KVM-GetMaxItems" mapIdentifier="shop-settings">
  <Scope>environment</Scope>
  <ExpiryTimeInSecs>60</ExpiryTimeInSecs>
  <Get assignTo="max.items"><Key><Parameter>orders.max-items</Parameter></Key></Get>
  <Get assignTo="region.limit">
    <Key><Parameter>limit</Parameter><Parameter>eu</Parameter></Key>
  </Get>
</KeyValueMapOperations>`),
    {
      policy: 'KVM-GetMaxItems',
      map: 'shop-settings',
      scope: 'environment',
      reads: ['orders.max-items', 'limit__eu'],
    },
  );
});

test('a policy without names uses kvmap and the environment', () => {
  assert.deepEqual(
    policyUse(`<KeyValueMapOperations name="KVM-Put">
  <Put><Key><Parameter ref="request.header.id"/></Key><Value>x</Value></Put>
  <Get assignTo="y"><Key><Parameter>flag</Parameter></Key></Get>
</KeyValueMapOperations>`),
    {
      policy: 'KVM-Put',
      map: 'kvmap',
      scope: 'environment',
      reads: ['flag'],
    },
  );
  const scoped = policyUse(`<KeyValueMapOperations name="KVM-Org">
  <MapName>org-config</MapName>
  <Scope>organization</Scope>
  <Get assignTo="z"><Key><Parameter>mode</Parameter></Key></Get>
</KeyValueMapOperations>`);
  assert.equal(scoped?.map, 'org-config');
  assert.equal(scoped?.scope, 'organization');
  assert.equal(
    policyUse(
      '<KeyValueMapOperations name="x"><MapName ref="map.name"/></KeyValueMapOperations>',
    ),
    undefined,
  );
  assert.equal(policyUse('<AssignMessage name="AM"/>'), undefined);
});

// A self-signed EC certificate for partner.example.com, valid from
// 2026-12-01 until 2036-11-28, and its public key
const certificate = `-----BEGIN CERTIFICATE-----
MIICRTCCAeoCCQD1x9QtpjKDhjAKBggqhkjOPQQDAjAwMRwwGgYDVQQDDBNwYXJ0
bmVyLmV4YW1wbGUuY29tMRAwDgYDVQQKDAdFeGFtcGxlMB4XDTI2MTIwMTE2NDc0
NloXDTM2MTEyODE2NDc0NlowMDEcMBoGA1UEAwwTcGFydG5lci5leGFtcGxlLmNv
bTEQMA4GA1UECgwHRXhhbXBsZTCCAUswggEDBgcqhkjOPQIBMIH3AgEBMCwGByqG
SM49AQECIQD/////AAAAAQAAAAAAAAAAAAAAAP///////////////zBbBCD/////
AAAAAQAAAAAAAAAAAAAAAP///////////////AQgWsY12Ko6k+ez671VdpiGvGUd
BrDMU7D2O848PifSYEsDFQDEnTYIhucEk2pmeOETnSa3gZ9+kARBBGsX0fLhLEJH
+Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT+NC4v4af5uO5+tKfA+eFivOM1drMV7O
y7ZAaDe/UfUCIQD/////AAAAAP//////////vOb6racXnoTzucrC/GMlUQIBAQNC
AATm2KiahAoO/8rcr1Nwqz16C1Qh9kRhyUkDiVIgdW8nU1ZmO46TKum2+xXubVSS
PClGZT6NHd3LNL/BZNaorWCmMAoGCCqGSM49BAMCA0kAMEYCIQC9oImN23FgxIBf
WTttZ0mA6f8X3alXiYqDvwOhMGpecAIhAMbRQJiMfliAHCVHb9debq10jsaIhMlX
DSwfb48jmxPw
-----END CERTIFICATE-----`;
const publicKey = `-----BEGIN PUBLIC KEY-----
MIIBSzCCAQMGByqGSM49AgEwgfcCAQEwLAYHKoZIzj0BAQIhAP////8AAAABAAAA
AAAAAAAAAAAA////////////////MFsEIP////8AAAABAAAAAAAAAAAAAAAA////
///////////8BCBaxjXYqjqT57PrvVV2mIa8ZR0GsMxTsPY7zjw+J9JgSwMVAMSd
NgiG5wSTamZ44ROdJreBn36QBEEEaxfR8uEsQkf4vOblY6RA8ncDfYEt6zOg9KE5
RdiYwpZP40Li/hp/m47n60p8D54WK84zV2sxXs7LtkBoN79R9QIhAP////8AAAAA
//////////+85vqtpxeehPO5ysL8YyVRAgEBA0IABObYqJqECg7/ytyvU3CrPXoL
VCH2RGHJSQOJUiB1bydTVmY7jpMq6bb7Fe5tVJI8KUZlPo0d3cs0v8Fk1qitYKY=
-----END PUBLIC KEY-----`;
const valid = Date.parse('2030-01-01');

test('certificates tell their subject and expiry', () => {
  const info = inspectValue(certificate, valid);
  assert.equal(info.format, 'certificate');
  assert.deepEqual(info.facts, [
    'CN=partner.example.com, O=Example',
    'Valid until 2036-11-28',
  ]);
  assert.equal(info.problem, undefined);
  assert.deepEqual(
    inspectValue(certificate, Date.parse('2036-11-20')).problem,
    {
      sign: 'warning',
      message: 'The certificate expires in 9 days, on 2036-11-28.',
    },
  );
  assert.deepEqual(
    inspectValue(certificate, Date.parse('2037-01-01')).problem,
    { sign: 'error', message: 'The certificate expired on 2036-11-28.' },
  );
  assert.deepEqual(inspectValue(publicKey, valid).facts, ['EC prime256v1']);
});

test('broken PEM layouts are recognized and repaired', () => {
  const oneLine = certificate.replace(/\n/g, ' ');
  const indented = certificate.replace(/^/gm, '    ');
  const squeezed = certificate
    .replace('-----BEGIN CERTIFICATE-----', '-----BEGINCERTIFICATE-----')
    .replace('-----END CERTIFICATE-----', '-----ENDCERTIFICATE-----');
  for (const broken of [oneLine, indented, squeezed]) {
    assert.equal(pemInfo(broken).broken, true, broken);
    assert.equal(
      inspectValue(broken, valid).problem?.message,
      'The line breaks or headers of the PEM block are broken. Repair PEM in the editor fixes them.',
    );
    assert.equal(repairPem(broken), certificate);
  }
  assert.equal(pemInfo(certificate).broken, false);
  assert.equal(
    repairPem(`${certificate} ${publicKey}`),
    `${certificate}\n${publicKey}`,
  );
  assert.deepEqual(
    inspectValue('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----')
      .problem,
    { sign: 'warning', message: 'The PEM block cannot be read.' },
  );
});

test('tokens and key sets tell their expiry and keys', () => {
  const expired = inspectValue(jwt, Date.parse('2031-01-01'));
  assert.deepEqual(expired.facts, ['Expires 2030-01-01']);
  assert.deepEqual(expired.problem, {
    sign: 'warning',
    message: 'The token expired on 2030-01-01.',
  });
  assert.deepEqual(
    inspectValue('{"keys":[{"kty":"RSA","kid":"a"},{"kty":"EC","kid":"b"}]}')
      .facts,
    ['2 keys: a, b'],
  );
});

test('hovers describe certificates and key sets', () => {
  assert.equal(
    describeValue(certificate, valid),
    [
      '**Certificate**',
      'Subject: CN=partner.example.com, O=Example',
      'Issuer: CN=partner.example.com, O=Example',
      'Valid from 2026-12-01 until 2036-11-28 (2524 days left)',
    ].join('\n\n'),
  );
  assert.equal(
    describeValue(
      '{"keys":[{"kty":"RSA","kid":"a","alg":"RS256","use":"sig"}]}',
    ),
    '**JWKS** with 1 key\n\n- a, RSA, RS256, sig',
  );
  assert.equal(describeValue('{"a":1}'), undefined);
});

test('hovers of tokens and lists cover the part under the mouse', () => {
  // A signature with a hyphen counts as one part
  const token = `${jwt.slice(0, -12)}c2ln-mF0dXJl`;
  const [header, payload] = token.split('.');
  const at = (offset: number) => hoverAt(` ${token}\n`, offset, valid);
  assert.match(
    at(1)?.text ?? '',
    /^\*\*JWT Header\*\*\n\n```json\n\{\n {2}"alg": "RS256"/,
  );
  assert.deepEqual([at(1)?.start, at(1)?.end], [1, 1 + header.length]);
  const second = at(header.length + 3);
  assert.match(
    second?.text ?? '',
    /^\*\*JWT Payload\*\*\n\nExpires 2030-01-01T00:00:00Z/,
  );
  assert.match(second?.text ?? '', /"sub": "shop"/);
  const signature = at(token.length - 2);
  assert.equal(
    signature?.text,
    '**JWT Signature**\n\nSigned with RS256. The signature is not checked.',
  );
  assert.equal(signature?.end, token.length + 1);
  assert.equal(signature?.start, header.length + payload.length + 3);
  assert.equal(at(0), undefined);

  const list = hoverAt('a.example,b.example,c.example', 12);
  assert.equal(
    list?.text,
    '**List** with 3 items\n\n1. a.example\n2. **b.example**\n3. c.example',
  );
  assert.deepEqual([list?.start, list?.end], [10, 19]);
});

test('lists and JWTs open in languages of their own', () => {
  assert.equal(languageOf(jwt), 'apigee-kvm-jwt');
  assert.equal(languageOf('a,b'), 'apigee-kvm-list');
  assert.equal(languageOf('{"keys":[{"kty":"RSA"}]}'), 'json');
  assert.equal(languageOf('plain'), 'plaintext');
});

test('lists warn about empty and repeated items', () => {
  assert.deepEqual(listProblems('a,,b,a\n'), [
    { start: 1, end: 3, message: 'Empty item.' },
    { start: 5, end: 6, message: 'a is in the list twice.' },
  ]);
  assert.deepEqual(listProblems('a, b'), []);
});

test('exports read back as imports, as apigeecli writes them', () => {
  const file = exportFile([
    { name: 'b', value: '{"x":1}' },
    { name: 'a', value: 'true' },
  ]);
  assert.equal(
    file,
    '{\n  "keyValueEntries": [\n    {\n      "name": "a",\n      "value": "true"\n    },\n    {\n      "name": "b",\n      "value": "{\\"x\\":1}"\n    }\n  ]\n}\n',
  );
  assert.deepEqual(parseImport(file), {
    entries: [
      { name: 'a', value: 'true' },
      { name: 'b', value: '{"x":1}' },
    ],
  });
  assert.deepEqual(parseImport('[{"name":"c","value":"1"}]'), {
    entries: [{ name: 'c', value: '1' }],
  });
});

test('imports refuse what Apigee cannot keep', () => {
  assert.deepEqual(parseImport('{'), { error: 'The file is not JSON.' });
  assert.deepEqual(parseImport('{"entries":[]}'), {
    error:
      'Expected {"keyValueEntries": [...]}, as apigeecli exports it, or a list of entries.',
  });
  assert.deepEqual(parseImport('[{"name":"a","value":1}]'), {
    error: 'Entry 1 needs a name and a value, both as text.',
  });
  assert.deepEqual(parseImport('[{"name":"a/b","value":"1"}]'), {
    error: 'Entry 1 has no name Apigee can read back.',
  });
  assert.deepEqual(
    parseImport('[{"name":"a","value":"1"},{"name":"a","value":"2"}]'),
    { error: 'a appears twice.' },
  );
  assert.deepEqual(
    parseImport(JSON.stringify([{ name: 'big', value: 'x'.repeat(10241) }])),
    { error: 'The value of big has more than 10 KB.' },
  );
});
