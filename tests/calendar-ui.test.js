'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { CALENDAR_ID } = require('../coffee-calendar');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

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
