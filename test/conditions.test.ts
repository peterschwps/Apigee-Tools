import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  conditionFormat,
  conditionOnOneLine,
  type ConditionLayout,
} from '../src/conditions';

const spaces: ConditionLayout = { indentUnit: '    ', tabSize: 4, width: 80 };

/** Formats every condition of a document and returns the result. */
function format(xml: string, layout = spaces): string {
  const { edits } = conditionFormat(xml, 0, xml.length, layout);
  return edits.reduceRight(
    (text, edit) =>
      text.slice(0, edit.start) + edit.text + text.slice(edit.end),
    xml,
  );
}

/** Wraps a one-line condition in a step, indented like a proxy endpoint. */
function step(condition: string, indent = '            '): string {
  return [
    `${indent}<Step>`,
    `${indent}    <Name>AM-Probe</Name>`,
    `${indent}    <Condition>${condition}</Condition>`,
    `${indent}</Step>`,
  ].join('\n');
}

/** Returns the formatted Condition element of a step. */
function formatted(condition: string, indent?: string): string {
  const lines = format(step(condition, indent)).split('\n');
  return lines.slice(2, -1).join('\n');
}

test('a condition that fits stays on one line', () => {
  const xml = step('request.verb = "GET"');
  assert.deepEqual(conditionFormat(xml, 0, xml.length, spaces), {
    count: 0,
    edits: [],
  });
});

test('a long chain breaks before each operator', () => {
  assert.equal(
    formatted(
      '(proxy.pathsuffix MatchesPath "/orders/{id}") and (request.verb = "GET") and (request.header.x-api-version = "2")',
      '        ',
    ),
    [
      '            <Condition>',
      '                (proxy.pathsuffix MatchesPath "/orders/{id}")',
      '                and (request.verb = "GET")',
      '                and (request.header.x-api-version = "2")',
      '            </Condition>',
    ].join('\n'),
  );
});

test('a group that does not fit opens over its own lines', () => {
  assert.equal(
    formatted(
      '!(request.header.x-env = "sandbox") &amp;&amp; (request.queryparam.region := "eu" || request.queryparam.region := "emea") &amp;&amp; request.header.x-canary != "true"',
      '    ',
    ),
    [
      '        <Condition>',
      '            !(request.header.x-env = "sandbox")',
      '            &amp;&amp; (',
      '                request.queryparam.region := "eu"',
      '                || request.queryparam.region := "emea"',
      '            )',
      '            &amp;&amp; request.header.x-canary != "true"',
      '        </Condition>',
    ].join('\n'),
  );
});

test('an and chain inside an or chain is indented to show its precedence', () => {
  assert.equal(
    formatted(
      '(found_spec_location = null) or (found_spec_location = "") and (found_api_id = null) or (found_api_id = "") and (found_version_id = null) or (found_version_id = "")',
    ),
    [
      '                <Condition>',
      '                    (found_spec_location = null)',
      '                    or (found_spec_location = "")',
      '                        and (found_api_id = null)',
      '                    or (found_api_id = "")',
      '                        and (found_version_id = null)',
      '                    or (found_version_id = "")',
      '                </Condition>',
    ].join('\n'),
  );
});

test('nested groups open only as far as they need to', () => {
  assert.equal(
    formatted(
      '((request.verb = "GET" or request.verb = "HEAD") and (response.status.code &gt;= 200 and response.status.code &lt; 300)) or (request.header.x-cache = "bypass" and request.header.x-debug = "true")',
    ),
    [
      '                <Condition>',
      '                    (',
      '                        (request.verb = "GET" or request.verb = "HEAD")',
      '                        and (',
      '                            response.status.code &gt;= 200',
      '                            and response.status.code &lt; 300',
      '                        )',
      '                    )',
      '                    or (',
      '                        request.header.x-cache = "bypass"',
      '                        and request.header.x-debug = "true"',
      '                    )',
      '                </Condition>',
    ].join('\n'),
  );
});

test('the word not and a long single comparison keep their text', () => {
  assert.equal(
    formatted(
      'NOT (request.header.x-region = "eu-west" OR request.header.x-region = "eu-central" OR request.header.x-region = "eu-north")',
    ),
    [
      '                <Condition>',
      '                    NOT (',
      '                        request.header.x-region = "eu-west"',
      '                        OR request.header.x-region = "eu-central"',
      '                        OR request.header.x-region = "eu-north"',
      '                    )',
      '                </Condition>',
    ].join('\n'),
  );
  const regex =
    'request.header.user-agent JavaRegex "^(Mozilla|Opera)/[0-9.]+ \\(Windows NT 10\\.0; Win64; x64\\).*$"';
  assert.equal(
    formatted(regex),
    [
      '                <Condition>',
      `                    ${regex}`,
      '                </Condition>',
    ].join('\n'),
  );
});

test('a single comparison stays whole, also in parentheses or after not', () => {
  const narrow = { ...spaces, width: 40 };
  assert.equal(
    format(
      '            <Condition>request.verb = "GET" and (request.header.user-agent JavaRegex "^Mozilla/.*$") and !(request.header.x-debug = "true") and (request.header.x-region = "eu" or request.header.x-region = "us")</Condition>',
      narrow,
    ),
    [
      '            <Condition>',
      '                request.verb = "GET"',
      '                and (request.header.user-agent JavaRegex "^Mozilla/.*$")',
      '                and !(request.header.x-debug = "true")',
      '                and (',
      '                    request.header.x-region = "eu"',
      '                    or request.header.x-region = "us"',
      '                )',
      '            </Condition>',
    ].join('\n'),
  );
});

test('formatting a formatted condition changes nothing', () => {
  const once = format(
    step(
      '(proxy.pathsuffix MatchesPath "/orders/{id}") and (request.verb = "PUT" or request.verb = "PATCH" or request.verb = "DELETE")',
    ),
  );
  assert.equal(conditionFormat(once, 0, once.length, spaces).count, 0);
});

test('a short condition over several lines joins one line with single spaces', () => {
  assert.equal(
    format(
      '<Flow>\n    <Condition>\n        request.verb   =  "GET"\n        and request.header.x  =  "a  b"\n    </Condition>\n</Flow>',
    ),
    '<Flow>\n    <Condition>request.verb = "GET" and request.header.x = "a  b"</Condition>\n</Flow>',
  );
});

test('tabs and Windows line endings are kept', () => {
  const xml =
    '<Flow>\r\n\t<Condition>(proxy.pathsuffix MatchesPath "/orders/{id}") and (request.verb = "GET") and (request.header.x-api-version = "2")</Condition>\r\n</Flow>';
  assert.equal(
    format(xml, { indentUnit: '\t', tabSize: 4, width: 80 }),
    [
      '<Flow>',
      '\t<Condition>',
      '\t\t(proxy.pathsuffix MatchesPath "/orders/{id}")',
      '\t\tand (request.verb = "GET")',
      '\t\tand (request.header.x-api-version = "2")',
      '\t</Condition>',
      '</Flow>',
    ].join('\r\n'),
  );
});

test('a condition after other elements on its line indents from the line', () => {
  assert.equal(
    format(
      '    <Step><Name>AM-Probe</Name><Condition>request.verb = "GET" and request.header.x-api-version = "2"</Condition></Step>',
    ),
    [
      '    <Step><Name>AM-Probe</Name><Condition>',
      '        request.verb = "GET" and request.header.x-api-version = "2"',
      '    </Condition></Step>',
    ].join('\n'),
  );
});

test('conditions that cannot be formatted are left alone', () => {
  const long = 'request.verb = "GET" and request.header.x-api-version = "2"';
  for (const condition of [
    `${long} <!-- comment -->`,
    `<![CDATA[${long}]]>`,
    `request.header.x = &quot;a&quot; and ${long}`,
    `${long} and`,
    `request.header.x = "unclosed and ${long}`,
    `(${long}`,
    '',
  ]) {
    const xml = step(condition, '                        ');
    assert.equal(
      conditionFormat(xml, 0, xml.length, spaces).count,
      0,
      condition,
    );
  }
});

test('only the conditions that the range touches are formatted', () => {
  const long =
    '(proxy.pathsuffix MatchesPath "/orders/{id}") and (request.verb = "GET") and (request.header.x-api-version = "2")';
  const xml = `<Flows>\n${step(long)}\n${step(long)}\n</Flows>`;
  const second = xml.lastIndexOf('<Condition>') + 1;
  assert.equal(conditionFormat(xml, second, second, spaces).count, 1);
  assert.equal(conditionFormat(xml, 0, second, spaces).count, 2);
  assert.equal(conditionFormat(xml, 0, 10, spaces).count, 0);
});

test('a condition shows on one line for display', () => {
  assert.equal(
    conditionOnOneLine(
      '\n  request.verb = "GET"\n  && (a = "x  y"\n  || b = 1)\n',
    ),
    'request.verb = "GET" && (a = "x  y" || b = 1)',
  );
  assert.equal(conditionOnOneLine('a = 1 and\n  and'), 'a = 1 and and');
});

test('a document with XML errors is not formatted', () => {
  const long =
    '(proxy.pathsuffix MatchesPath "/orders/{id}") and (request.verb = "GET") and (request.header.x-api-version = "2")';
  for (const xml of [
    `<Flow>\n    <Condition>${long}</Condition>\n    <Bad>\n</Flow>`,
    `<Flow>\n    <Condition>request.verb = "GET" && ${long}</Condition>\n</Flow>`,
  ]) {
    assert.equal(conditionFormat(xml, 0, xml.length, spaces).count, 0);
  }
});

test('a string ends at the next quote, also after a backslash', () => {
  assert.equal(
    formatted(
      'request.header.path = "C:\\" and request.header.y = "two  spaces" and request.header.z = "q"',
    ),
    [
      '                <Condition>',
      '                    request.header.path = "C:\\"',
      '                    and request.header.y = "two  spaces"',
      '                    and request.header.z = "q"',
      '                </Condition>',
    ].join('\n'),
  );
});

test('the words of a comparison keep whether they were apart', () => {
  assert.equal(
    formatted(
      'request.verb="GET" and request.header.x ="1" and request.header.y=  "2" and request.header.z = 1',
    ),
    [
      '                <Condition>',
      '                    request.verb="GET"',
      '                    and request.header.x ="1"',
      '                    and request.header.y= "2"',
      '                    and request.header.z = 1',
      '                </Condition>',
    ].join('\n'),
  );
});

test('&& and || written as character references are operators', () => {
  assert.equal(
    formatted(
      'request.verb = "GET" &#38;&#38; request.header.a = "1" &#x26;&#x26; (request.header.b = 2 &#124;&#124; c = 3)',
    ),
    [
      '                <Condition>',
      '                    request.verb = "GET"',
      '                    &#38;&#38; request.header.a = "1"',
      '                    &#x26;&#x26; (request.header.b = 2 &#124;&#124; c = 3)',
      '                </Condition>',
    ].join('\n'),
  );
});

// Scenarios that formatting must handle: it changes only whitespace outside
// strings, keeps strings and XML intact, and is stable when repeated
const long = (count: number, operator = 'and') =>
  Array.from(
    { length: count },
    (_, index) => `request.header.x-long-header-${index} = "value-${index}"`,
  ).join(` ${operator} `);
const scenarios: [string, string, 'formats' | 'skipped'][] = [
  [
    'mixed spellings of and',
    'request.verb = "GET" AND request.header.a = "1" And request.header.b = "2" and c = 3',
    'formats',
  ],
  [
    'mixed spellings of or',
    'request.header.aaaa = 1 OR request.header.bbbb = 2 Or request.header.c = 3 or d = 4 || e = 5',
    'formats',
  ],
  [
    '&& without spaces',
    '(request.verb = "GET")&amp;&amp;(request.header.x-forwarded-proto = "https")&amp;&amp;(z = "1")',
    'formats',
  ],
  [
    'word operators at parentheses',
    '(request.verb = "GET")and(request.header.x-forwarded-proto = "https")and(z = "1")',
    'formats',
  ],
  [
    '! with and without a space',
    '! (request.header.x-debug = "true") and !(request.header.x-trace = "1") and z = 1',
    'formats',
  ],
  [
    '!= as a comparison',
    'request.header.xxxx != "a" and request.header.yyyy != "b" and request.header.zz != "c"',
    'formats',
  ],
  [
    'operators inside strings',
    'request.header.x = "a and b" and request.header.y = "(c or d)" and z = "e &amp;&amp; f || g"',
    'formats',
  ],
  [
    'variables in single quotes',
    '\'request.header.help!me\' = "yes" and \'request.header.x-and-or\' = "no" and z = 1',
    'formats',
  ],
  [
    'comparison words and entities',
    'response.status.code GreaterThanOrEquals 200 and response.status.code &lt; 300 and x = "a&amp;b"',
    'formats',
  ],
  [
    'tabs and repeated spaces',
    'request.verb\t=\t"GET"   and    request.header.x   =  "a  b"   and request.header.long-name = "x"',
    'formats',
  ],
  [
    'no-break spaces',
    'request.verb\u00a0=\u00a0"GET" and request.header.x-forwarded-proto = "https" and z = 1',
    'formats',
  ],
  [
    'keywords inside names',
    'request.header.and = "1" and request.queryparam.or = "2" and request.header.not = "3" and x = 1',
    'formats',
  ],
  [
    'double negation',
    '!!(request.verb = "GET") and not not (request.header.x = "1") and request.header.y = "22"',
    'formats',
  ],
  [
    'line break in a string',
    'request.header.x = "first\nsecond" and request.header.y-long-name-here = "value two" and z = 1',
    'formats',
  ],
  [
    'redundant parentheses',
    '((request.verb = "GET")) and ((request.header.x-forwarded-proto = "https")) and z = 1',
    'formats',
  ],
  [
    'and chain first in an or chain',
    'request.verb = "GET" and request.header.a = "1" or request.verb = "POST" and request.header.b = "2"',
    'formats',
  ],
  [
    'and in or with a long group',
    'request.verb = "GET" or request.verb = "POST" and (request.header.content-type = "application/json" or request.header.content-type = "text/json")',
    'formats',
  ],
  [
    'deep nesting',
    '(((request.verb = "GET" or request.verb = "HEAD") and (request.header.a = "1" or request.header.b = "2")) or ((request.verb = "POST") and (request.header.c = "3" and request.header.d = "4")))',
    'formats',
  ],
  ['300 operands', long(300), 'formats'],
  ['150 nested groups', '('.repeat(150) + long(2) + ')'.repeat(150), 'formats'],
  [
    'unquoted regex with parentheses',
    'request.header.x JavaRegex ^(a|b)$ and request.verb = "GET" and request.header.y = "long value"',
    'skipped',
  ],
  [
    'unclosed string',
    'request.header.x = "abc and request.verb = "GET" and request.header.y = "long value here"',
    'skipped',
  ],
  [
    'empty parentheses',
    '() and request.verb = "GET" and request.header.x-forwarded-proto = "https"',
    'skipped',
  ],
  [
    'missing )',
    '(request.verb = "GET" and request.header.x-forwarded-proto = "https" and z = 1',
    'skipped',
  ],
  [
    'extra )',
    'request.verb = "GET") and request.header.x-forwarded-proto = "https" and z = 1',
    'skipped',
  ],
  [
    'adjacent groups',
    '(request.verb = "GET")(request.header.x = "1") and request.header.y = "long value here ok"',
    'skipped',
  ],
  [
    'operator first',
    'and request.verb = "GET" and request.header.x-forwarded-proto = "https" and q = 1',
    'skipped',
  ],
];

for (const [title, condition, expected] of scenarios) {
  test(`scenario: ${title}`, () => {
    for (const layout of [spaces, { ...spaces, width: 40 }]) {
      const xml = step(condition);
      const once = format(xml, layout);
      if (expected === 'skipped') {
        assert.equal(once, xml);
        continue;
      }
      assert.notEqual(once, xml);
      const before = /<Condition>([\s\S]*)<\/Condition>/.exec(xml)![1];
      const after = /<Condition>([\s\S]*)<\/Condition>/.exec(once)![1];
      const strings = (text: string) => text.match(/"[^"]*"|'[^']*'/g);
      assert.equal(after.replace(/\s+/g, ''), before.replace(/\s+/g, ''));
      assert.deepEqual(strings(after), strings(before));
      assert.equal(conditionOnOneLine(after), conditionOnOneLine(before));
      assert.equal(format(once, layout), once);
      assert.ok(!/[ \t]$/m.test(once), 'trailing whitespace');
    }
  });
}
