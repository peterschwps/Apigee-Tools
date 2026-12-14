import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  closestValue,
  disableDirectiveEdit,
  type TextEdit,
} from '../src/fixes';
import { lintIgnoringFileName as lint, policyFile, specs } from './support';

function applyEdit(xml: string, edit: TextEdit | undefined): string {
  assert.ok(edit, 'expected an edit');
  return xml.slice(0, edit.start) + edit.text + xml.slice(edit.end);
}

function firstIssue(xml: string) {
  const [issue] = lint(xml, policyFile, specs);
  assert.ok(issue, 'expected an issue');
  return issue;
}

test('closestValue suggests only a single close value', () => {
  assert.equal(closestValue('flase', ['true', 'false']), 'false');
  assert.equal(closestValue('tru', ['true', 'false']), 'true');
  assert.equal(closestValue('TRUE', ['true', 'false']), 'true');
  assert.equal(closestValue('requst', ['request', 'response']), 'request');

  // Distant or equally close values get none
  assert.equal(closestValue('yes', ['true', 'false']), undefined);
  assert.equal(closestValue('px', ['ps', 'pm']), undefined);

  // Values compare in a normalized form
  const withoutHyphens = (text: string) => text.replace(/-/g, '');
  assert.equal(
    closestValue(
      'applicaton-json',
      ['application/json', 'applicationjson'],
      withoutHyphens,
    ),
    'applicationjson',
  );
});

test('AX105 names the closest value as replacement, and none for distant values', () => {
  const close = firstIssue(
    '<FlowCallout name="FC-Test" enabled="flase"><SharedFlowBundle>s</SharedFlowBundle></FlowCallout>',
  );
  assert.equal(close.rule, 'AX105');
  assert.equal(close.replacement, 'false');
  assert.match(close.message, /Did you mean "false"\?$/);
  const distant = firstIssue(
    '<FlowCallout name="FC-Test" enabled="yes"><SharedFlowBundle>s</SharedFlowBundle></FlowCallout>',
  );
  assert.equal(distant.replacement, undefined);
  assert.equal(distant.message, 'Expected one of: true, false.');
});

test('disable edit inserts an indented directive that suppresses the issue', () => {
  const xml =
    '<RaiseFault name="RF-Test">\n  <Properties/>\n  <FaultResponse><Set><StatusCode>500</StatusCode></Set></FaultResponse>\n</RaiseFault>';
  const issue = firstIssue(xml);
  const edited = applyEdit(
    xml,
    disableDirectiveEdit(xml, issue.start, issue.rule),
  );
  assert.match(
    edited,
    /\n {2}<!-- apigee-tools disable=AX101 -->\n {2}<Properties\/>/,
  );
  assert.deepEqual(lint(edited, policyFile, specs), []);
});

test('disable edit extends a directive on the previous line', () => {
  const xml =
    '<RaiseFault name="RF-Test">\n  <!-- apigee-tools disable=AX103 -->\n  <Properties/>\n  <FaultResponse><Set><StatusCode>500</StatusCode></Set></FaultResponse>\n</RaiseFault>';
  const issue = firstIssue(xml);
  const edited = applyEdit(
    xml,
    disableDirectiveEdit(xml, issue.start, issue.rule),
  );
  assert.match(
    edited,
    /<!-- apigee-tools disable=AX103,AX101 -->\n {2}<Properties\/>/,
  );
  assert.deepEqual(lint(edited, policyFile, specs), []);
  assert.equal(
    disableDirectiveEdit(edited, edited.indexOf('Properties'), 'AX101'),
    undefined,
  );
});

test('disable edit preserves CRLF line endings', () => {
  const xml =
    '<RaiseFault name="RF-Test">\r\n  <Properties/>\r\n  <FaultResponse><Set><StatusCode>500</StatusCode></Set></FaultResponse>\r\n</RaiseFault>';
  const edit = disableDirectiveEdit(xml, xml.indexOf('Properties'), 'AX101');
  assert.equal(edit?.text, '  <!-- apigee-tools disable=AX101 -->\r\n');
});

test('disable edit refuses positions inside a start tag or on the XML declaration', () => {
  const multiline =
    '<FlowCallout name="FC-Test"\n    enabled="flase">\n  <SharedFlowBundle>s</SharedFlowBundle>\n</FlowCallout>';
  assert.equal(
    disableDirectiveEdit(multiline, multiline.indexOf('flase'), 'AX105'),
    undefined,
  );
  const declared = '<?xml version="1.0"?><RaiseFault/>';
  assert.equal(
    disableDirectiveEdit(declared, declared.indexOf('RaiseFault'), 'AX104'),
    undefined,
  );
});
