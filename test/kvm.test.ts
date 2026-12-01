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
  policyUse,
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
  const info = inspectValue('config', '{\n  "secret": "s3cr3t",\n}');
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

test('secrets are recognized by content, then by name', () => {
  const secret = (name: string, value: string) =>
    inspectValue(name, value).secret;
  assert.equal(
    secret(
      'signing',
      '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----',
    ),
    true,
  );
  assert.equal(secret('token', jwt), true);
  assert.equal(secret('backend', 'c2hvcDpzM2NyM3Q='), true);
  assert.equal(secret('idp', '{"client_id":"a","client_secret":"b"}'), true);
  assert.equal(secret('signing', '{"keys":[{"kty":"RSA","d":"x"}]}'), true);
  assert.equal(secret('backend.password', 's3cr3t'), true);
  assert.equal(secret('partner-api-key', 'k7Qx2'), true);
  assert.equal(secret('token.url', 'https://idp.example.com/token'), false);
  assert.equal(secret('feature.flag', 'true'), false);
  assert.equal(secret('config', '{"limits":{"maxItems":50}}'), false);
  assert.deepEqual(inspectValue('origins', 'a.com,b.com,c.com').facts, [
    '3 items',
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

test('broken JSON and XML meant as XML are refused', () => {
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
});

test('values above 10 KB are refused', () => {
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
      dynamic: false,
      writes: false,
      expiry: 60,
    },
  );
});

test('a policy without names uses kvmap, the environment, and 300 s', () => {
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
      dynamic: true,
      writes: true,
      expiry: 300,
    },
  );
  const scoped = policyUse(`<KeyValueMapOperations name="KVM-Org">
  <MapName>org-config</MapName>
  <Scope>organization</Scope>
  <ExpiryTimeInSecs ref="flow.ttl">10</ExpiryTimeInSecs>
  <Get assignTo="z"><Key><Parameter>mode</Parameter></Key></Get>
</KeyValueMapOperations>`);
  assert.equal(scoped?.map, 'org-config');
  assert.equal(scoped?.scope, 'organization');
  assert.equal(scoped?.expiry, undefined);
  assert.equal(
    policyUse(
      '<KeyValueMapOperations name="x"><MapName ref="map.name"/></KeyValueMapOperations>',
    ),
    undefined,
  );
  assert.equal(policyUse('<AssignMessage name="AM"/>'), undefined);
});
