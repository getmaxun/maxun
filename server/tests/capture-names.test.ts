import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addTextCapture } from '../../maxun-core/src/utils/textCaptures.ts';
import { findCaptureGroup } from '../src/utils/captureGroup.ts';

test('text captures with different names keep their own rows', () => {
  const groups = {};
  addTextCapture(groups, 'Heading', { Title: 'Widget' });
  addTextCapture(groups, 'Offer', { Title: 'Widget', Price: '9 EUR' });
  assert.deepEqual(groups, {
    Heading: [{ Title: 'Widget' }],
    Offer: [{ Title: 'Widget', Price: '9 EUR' }],
  });
});

test('text captures with the same name are joined into one row', () => {
  const groups = {};
  addTextCapture(groups, 'Text Data', { Title: 'Widget' });
  assert.deepEqual(addTextCapture(groups, 'Text Data', { Price: '9 EUR', Stock: undefined }), [
    { Title: 'Widget', Price: '9 EUR' },
  ]);
});

test('a field repeated under the same name starts a new row', () => {
  const groups = {};
  addTextCapture(groups, 'Offer', { Title: 'Widget', Price: '9 EUR' });
  addTextCapture(groups, 'Offer', { Title: 'Gadget' });
  assert.deepEqual(addTextCapture(groups, 'Offer', { Price: '5 EUR' }), [
    { Title: 'Widget', Price: '9 EUR' },
    { Title: 'Gadget', Price: '5 EUR' },
  ]);
});

test('the rows of the action that has just run are returned', () => {
  const texts = { Heading: [{ Title: 'Widget' }], Offer: [{ Price: '9 EUR' }] };
  assert.equal(findCaptureGroup('scrapeSchema', texts, 'Heading'), texts.Heading);
  assert.equal(findCaptureGroup('scrapeSchema', texts, 'Offer'), texts.Offer);

  // Number-like keys come first in an object, whatever the order of the captures.
  const lists = { Products: [{ Name: 'Widget' }], 2024: [{ Name: 'Gadget' }] };
  assert.equal(findCaptureGroup('scrapeList', lists, '2024'), lists[2024]);
});

test('captures without a name', () => {
  const texts = { Heading: [{ Title: 'Widget' }], Texts: [{ Price: '9 EUR' }] };
  assert.equal(findCaptureGroup('scrapeSchema', texts, 'scrapeSchema'), texts.Texts);
  assert.equal(findCaptureGroup('scrapeList', { 'List 1': [] }, 'scrapeList'), undefined);
  assert.equal(findCaptureGroup('scrapeSchema', {}, 'scrapeSchema'), undefined);
});
