'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const {
  CALENDAR_ID,
  CALENDAR_NAME,
  getTimeZoneOffsetString,
  buildSundayEventBody,
  syncSundayCoffeeEvent,
  escapeIcsText,
  foldIcsLine,
  buildIcsFeed,
  extractCurrentNotesText,
} = require('../coffee-calendar');

const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

test('Pacific offset resolves winter PST (-08:00) and summer PDT (-07:00) across DST boundaries', () => {
  assert.equal(getTimeZoneOffsetString('2026-12-20', '09:00:00'), '-08:00');
  assert.equal(getTimeZoneOffsetString('2026-07-12', '09:00:00'), '-07:00');
  // Spring-forward Sunday in 2026 is March 8 (09:00 is already PDT).
  assert.equal(getTimeZoneOffsetString('2026-03-08', '09:00:00'), '-07:00');
  // Fall-back Sunday in 2026 is November 1 (09:00 is already PST).
  assert.equal(getTimeZoneOffsetString('2026-11-01', '09:00:00'), '-08:00');
});

test('Sunday event payload uses Cafe Herrild naming without encoding time in title', () => {
  const body = buildSundayEventBody('2026-12-20', 'Bringing holiday espresso beans!');
  assert.equal(body.summary, 'Coffee at Cafe Herrild');
  assert.doesNotMatch(body.summary, /9:00|11:00|AM|PM/i);
  assert.equal(body.location, 'Our place');
  assert.equal(body.start.dateTime, '2026-12-20T09:00:00-08:00');
  assert.equal(body.end.dateTime, '2026-12-20T11:00:00-08:00');
  assert.equal(body.extendedProperties.private.sundayCoffeeDate, '2026-12-20');
  assert.match(body.description, /^Bringing holiday espresso beans!\n\nLatest status: https:\/\/coffee\.herrild\.net$/);
});

test('syncSundayCoffeeEvent creates, updates, and deletes only tagged Sunday events without touching manual events', async () => {
  const calls = [];
  const makeResponse = (status, body) => ({
    status,
    ok: status >= 200 && status < 300,
    async json() { return body; },
    async text() { return JSON.stringify(body); },
  });

  // 1. Create when ON and none exists
  let res = await syncSundayCoffeeEvent({
    accessToken: 'tok',
    branchDate: '2026-12-20',
    coffeeStatus: true,
    notes: 'Fresh roast',
    fetchImpl: async (url, opts) => {
      calls.push({ method: opts.method, url, body: opts.body });
      if (opts.method === 'GET') return makeResponse(200, { items: [] });
      if (opts.method === 'POST') return makeResponse(200, { id: 'evt-1' });
      throw new Error(`Unexpected ${opts.method}`);
    },
  });
  assert.equal(res.action, 'created');
  assert.equal(res.eventId, 'evt-1');
  assert.match(calls[0].url, /privateExtendedProperty=sundayCoffeeDate%3D2026-12-20/);

  // 2. Update in place when ON and already exists
  calls.length = 0;
  res = await syncSundayCoffeeEvent({
    accessToken: 'tok',
    branchDate: '2026-12-20',
    coffeeStatus: true,
    notes: 'Updated roast',
    fetchImpl: async (url, opts) => {
      calls.push({ method: opts.method, url });
      if (opts.method === 'GET') return makeResponse(200, { items: [{ id: 'evt-1', status: 'confirmed' }] });
      if (opts.method === 'PATCH') return makeResponse(200, { id: 'evt-1' });
      throw new Error(`Unexpected ${opts.method}`);
    },
  });
  assert.equal(res.action, 'updated');
  assert.equal(calls[1].method, 'PATCH');

  // 3. Delete when OFF
  calls.length = 0;
  res = await syncSundayCoffeeEvent({
    accessToken: 'tok',
    branchDate: '2026-12-20',
    coffeeStatus: false,
    fetchImpl: async (url, opts) => {
      calls.push({ method: opts.method, url });
      if (opts.method === 'GET') return makeResponse(200, { items: [{ id: 'evt-1', status: 'confirmed' }] });
      if (opts.method === 'DELETE') return makeResponse(204, null);
      throw new Error(`Unexpected ${opts.method}`);
    },
  });
  assert.equal(res.action, 'deleted');
  assert.equal(calls[1].method, 'DELETE');
});

test('buildIcsFeed includes both Sunday Coffee and manual custom events with 1-hour VALARM and CRLF endings', () => {
  const events = [
    {
      id: 'xmas',
      iCalUID: 'xmas-2026@google.com',
      summary: 'Cafe Herrild Christmas Eve Cocoa',
      location: 'Our place',
      description: 'Hot cocoa, espresso & cookies!',
      status: 'confirmed',
      sequence: 1,
      updated: '2026-12-13T18:00:00.000Z',
      start: { dateTime: '2026-12-24T16:00:00-08:00', timeZone: 'America/Los_Angeles' },
      end: { dateTime: '2026-12-24T19:00:00-08:00', timeZone: 'America/Los_Angeles' },
    },
    {
      id: 'allday',
      iCalUID: 'holiday-allday@google.com',
      summary: 'New Year Open House',
      status: 'confirmed',
      updated: '2026-12-13T18:05:00.000Z',
      start: { date: '2027-01-01' },
      end: { date: '2027-01-02' },
    },
    {
      id: 'old-event',
      iCalUID: 'old@google.com',
      summary: 'Ancient event',
      status: 'confirmed',
      updated: '2025-01-01T00:00:00.000Z',
      start: { dateTime: '2025-01-05T09:00:00-08:00', timeZone: 'America/Los_Angeles' },
      end: { dateTime: '2025-01-05T11:00:00-08:00', timeZone: 'America/Los_Angeles' },
    },
  ];

  const ics = buildIcsFeed(events, { now: new Date('2026-12-13T19:00:00Z') });
  assert.ok(ics.includes('\r\n'));
  assert.ok(!ics.replace(/\r\n/g, '').includes('\n'), 'must use strict CRLF endings');
  assert.ok(ics.includes(`X-WR-CALNAME:${CALENDAR_NAME}`));
  assert.ok(ics.includes('SUMMARY:Cafe Herrild Christmas Eve Cocoa'));
  assert.ok(ics.includes('DTSTART;TZID=America/Los_Angeles:20261224T160000'));
  assert.ok(ics.includes('TRIGGER;RELATED=START:-PT60M'));
  assert.ok(ics.includes('DTSTART;VALUE=DATE:20270101'));
  assert.ok(ics.includes('TRIGGER;RELATED=START:PT8H'));
  assert.ok(!ics.includes('Ancient event'), 'expired non-recurring events >30d old are pruned');

  // Output must be byte-for-byte deterministic for identical input.
  const icsSecond = buildIcsFeed(events.slice().reverse(), { now: new Date('2026-12-13T19:00:00Z') });
  assert.equal(icsSecond, ics);
});

test('RFC 5545 escaping and 75-octet folding handle special characters and multibyte UTF-8 safely', () => {
  assert.equal(escapeIcsText('A, B; C\\D\nLine 2'), 'A\\, B\\; C\\\\D\\nLine 2');
  const folded = foldIcsLine(`DESCRIPTION:${'☕'.repeat(40)}`);
  for (const line of folded.split('\r\n')) {
    assert.ok(Buffer.byteLength(line, 'utf8') <= 75, `line exceeded 75 octets: ${Buffer.byteLength(line, 'utf8')}`);
  }
});

test('extractCurrentNotesText decodes visible notes and ignores hidden empty note blocks', () => {
  assert.equal(extractCurrentNotesText(html), '');
  const populated = html.replace(
    /<!-- COFFEE_NOTES_START -->[\s\S]*?<!-- COFFEE_NOTES_END -->/,
    '<!-- COFFEE_NOTES_START --><section class="week-note" aria-labelledby="note-title"><h2 id="note-title">This week</h2><p>Oat milk &amp; &quot;pour overs&quot;<br>See you soon!</p></section><!-- COFFEE_NOTES_END -->',
  );
  assert.equal(extractCurrentNotesText(populated), 'Oat milk & "pour overs"\nSee you soon!');
});

test('index.html exposes expandable Subscribe to events drawer with instructions before calendar buttons', () => {
  assert.match(html, /<details class="calendar-drawer">/);
  assert.match(html, /<summary>📅 Subscribe to events<\/summary>/);
  assert.ok(html.includes(`https://calendar.google.com/calendar/u/0/r?cid=${CALENDAR_ID}`));
  assert.ok(html.includes('href="webcal://coffee.herrild.net/coffee.ics"'));
  assert.match(html, /Remove Alerts/);
  assert.match(html, /https:\/\/calendar\.google\.com\/calendar\/r\/settings\/calendar\/[A-Za-z0-9+/]+/);
  assert.match(html, /href="resources\/coffee_icon\.png"/);
  const stepsIndex = html.indexOf('<div class="calendar-steps">');
  const actionsIndex = html.indexOf('<div class="calendar-actions">');
  assert.ok(stepsIndex > 0 && actionsIndex > stepsIndex, 'instructions must appear above the calendar buttons');
});
