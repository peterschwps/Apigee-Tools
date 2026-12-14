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
