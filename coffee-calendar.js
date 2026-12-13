'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const CALENDAR_ID = 'a032fd2c6a21c1e851596b7abb75639fa7c009f206c6fb98014ce5fa081c5bb8@group.calendar.google.com';
const CALENDAR_NAME = 'Cafe Herrild';
const CALENDAR_DESCRIPTION = 'Coffee and community gatherings at Cafe Herrild. Latest status: https://coffee.herrild.net';
const TIME_ZONE = 'America/Los_Angeles';
const DEFAULT_EVENT_SUMMARY = 'Coffee at Cafe Herrild';
const DEFAULT_EVENT_LOCATION = 'Our place';
const DEFAULT_START_TIME = '09:00:00';
const DEFAULT_END_TIME = '11:00:00';
const DEFAULT_ALARM_MINUTES = 60;
const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events';
const CALENDAR_API_BASE = 'https://www.googleapis.com/calendar/v3';
const GOOGLE_TOKEN_URI = 'https://oauth2.googleapis.com/token';

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64url');
}

function getTimeZoneOffsetString(dateStr, timeStr = '09:00:00', timeZone = TIME_ZONE) {
  const [year, month, day] = dateStr.split('-').map(Number);
  const [hour, minute, second = 0] = timeStr.split(':').map(Number);
  // Start with a UTC guess and refine twice so DST transitions resolve accurately.
  let guessMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const partsFmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  for (let i = 0; i < 3; i += 1) {
    const p = Object.fromEntries(partsFmt.formatToParts(new Date(guessMs)).map(({ type, value }) => [type, value]));
    const zonedAsUtc = Date.UTC(
      Number(p.year), Number(p.month) - 1, Number(p.day),
      Number(p.hour), Number(p.minute), Number(p.second),
    );
    const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
    const diffMs = targetAsUtc - zonedAsUtc;
    if (diffMs === 0) break;
    guessMs += diffMs;
  }
  const offsetMinutes = Math.round((Date.UTC(year, month - 1, day, hour, minute, second) - guessMs) / 60000);
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

function buildSundayEventBody(branchDate, notes = '') {
  const trimmedNotes = String(notes || '').replace(/\r\n?/g, '\n').trim();
  const statusLine = 'Latest status: https://coffee.herrild.net';
  const description = trimmedNotes ? `${trimmedNotes}\n\n${statusLine}` : statusLine;
  const startOffset = getTimeZoneOffsetString(branchDate, DEFAULT_START_TIME, TIME_ZONE);
  const endOffset = getTimeZoneOffsetString(branchDate, DEFAULT_END_TIME, TIME_ZONE);

  return {
    summary: DEFAULT_EVENT_SUMMARY,
    location: DEFAULT_EVENT_LOCATION,
    description,
    start: {
      dateTime: `${branchDate}T${DEFAULT_START_TIME}${startOffset}`,
      timeZone: TIME_ZONE,
    },
    end: {
      dateTime: `${branchDate}T${DEFAULT_END_TIME}${endOffset}`,
      timeZone: TIME_ZONE,
    },
    extendedProperties: {
      private: {
        sundayCoffeeDate: branchDate,
        managedBy: 'sunday-coffee-workflow',
      },
    },
  };
}

function parseServiceAccount(raw) {
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!parsed || !parsed.client_email || !parsed.private_key) {
    throw new Error('Invalid Google service account JSON: missing client_email or private_key');
  }
  return parsed;
}

async function getAccessToken(serviceAccountRaw, fetchImpl = fetch) {
  const sa = parseServiceAccount(serviceAccountRaw);
  const tokenUri = sa.token_uri || GOOGLE_TOKEN_URI;
  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(JSON.stringify({
    iss: sa.client_email,
    scope: CALENDAR_SCOPE,
    aud: tokenUri,
    iat: nowSec,
    exp: nowSec + 3600,
  }));
  const signingInput = `${header}.${payload}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  const signature = signer.sign(sa.private_key, 'base64url');
  const assertion = `${signingInput}.${signature}`;

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });

  const response = await fetchImpl(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!response.ok) {
    throw new Error(`Google OAuth token exchange failed (${response.status}): ${await response.text()}`);
  }
  const data = await response.json();
  if (!data.access_token) {
    throw new Error('Google OAuth token response missing access_token');
  }
  return data.access_token;
}

async function calendarRequest(accessToken, pathAndQuery, options = {}, fetchImpl = fetch) {
  const url = `${CALENDAR_API_BASE}${pathAndQuery}`;
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    ...(options.headers || {}),
  };
  const response = await fetchImpl(url, { ...options, headers });
  if (response.status === 204) return null;
  if (!response.ok) {
    throw new Error(`Google Calendar API ${options.method || 'GET'} ${pathAndQuery} failed (${response.status}): ${await response.text()}`);
  }
  return response.json();
}

async function syncSundayCoffeeEvent({
  accessToken,
  calendarId = CALENDAR_ID,
  branchDate,
  coffeeStatus,
  notes = '',
  fetchImpl = fetch,
}) {
  const encodedCal = encodeURIComponent(calendarId);
  const query = new URLSearchParams({
    privateExtendedProperty: `sundayCoffeeDate=${branchDate}`,
    showDeleted: 'false',
    singleEvents: 'false',
  });
  const existing = await calendarRequest(
    accessToken,
    `/calendars/${encodedCal}/events?${query.toString()}`,
    { method: 'GET' },
    fetchImpl,
  );
  const matches = (existing && Array.isArray(existing.items) ? existing.items : [])
    .filter(item => item.status !== 'cancelled');

  if (!coffeeStatus) {
    for (const item of matches) {
      await calendarRequest(
        accessToken,
        `/calendars/${encodedCal}/events/${encodeURIComponent(item.id)}`,
        { method: 'DELETE' },
        fetchImpl,
      );
    }
    return { action: matches.length ? 'deleted' : 'noop', count: matches.length };
  }

  const eventBody = buildSundayEventBody(branchDate, notes);
  if (matches.length > 0) {
    const [primary, ...duplicates] = matches;
    const updated = await calendarRequest(
      accessToken,
      `/calendars/${encodedCal}/events/${encodeURIComponent(primary.id)}`,
      { method: 'PATCH', body: JSON.stringify(eventBody) },
      fetchImpl,
    );
    for (const dup of duplicates) {
      await calendarRequest(
        accessToken,
        `/calendars/${encodedCal}/events/${encodeURIComponent(dup.id)}`,
        { method: 'DELETE' },
        fetchImpl,
      );
    }
    return { action: 'updated', eventId: updated.id };
  }

  const created = await calendarRequest(
    accessToken,
    `/calendars/${encodedCal}/events`,
    { method: 'POST', body: JSON.stringify(eventBody) },
    fetchImpl,
  );
  return { action: 'created', eventId: created.id };
}

async function listCalendarEvents({
  accessToken,
  calendarId = CALENDAR_ID,
  fetchImpl = fetch,
}) {
  const encodedCal = encodeURIComponent(calendarId);
  const items = [];
  let pageToken = '';
  do {
    const query = new URLSearchParams({
      showDeleted: 'false',
      singleEvents: 'false',
      maxResults: '250',
    });
    if (pageToken) query.set('pageToken', pageToken);
    const data = await calendarRequest(
      accessToken,
      `/calendars/${encodedCal}/events?${query.toString()}`,
      { method: 'GET' },
      fetchImpl,
    );
    if (data && Array.isArray(data.items)) {
      items.push(...data.items);
    }
    pageToken = data && data.nextPageToken ? data.nextPageToken : '';
  } while (pageToken);

  return items.filter(event => event && event.status !== 'cancelled' && event.start);
}

function escapeIcsText(value) {
  return String(value || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

function foldIcsLine(line) {
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length <= 75) return line;
  const parts = [];
  let current = '';
  let currentBytes = 0;
  let limit = 75;
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (currentBytes + chBytes > limit && current.length > 0) {
      parts.push(current);
      current = ` ${ch}`;
      currentBytes = 1 + chBytes;
      limit = 75;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current) parts.push(current);
  return parts.join('\r\n');
}

function formatUtcTimestamp(isoString) {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '20260101T000000Z';
  const y = String(date.getUTCFullYear()).padStart(4, '0');
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return `${y}${m}${d}T${hh}${mm}${ss}Z`;
}

function formatLocalWallTimestamp(isoDateTime, timeZone = TIME_ZONE) {
  const date = new Date(isoDateTime);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid event dateTime: ${isoDateTime}`);
  }
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date).map(({ type, value }) => [type, value]));
  return `${parts.year}${parts.month}${parts.day}T${parts.hour}${parts.minute}${parts.second}`;
}

function formatIcsDateBoundary(propName, boundary) {
  if (boundary.date) {
    return `${propName};VALUE=DATE:${boundary.date.replace(/-/g, '')}`;
  }
  if (boundary.dateTime) {
    if (boundary.timeZone === TIME_ZONE) {
      return `${propName};TZID=${TIME_ZONE}:${formatLocalWallTimestamp(boundary.dateTime, TIME_ZONE)}`;
    }
    return `${propName}:${formatUtcTimestamp(boundary.dateTime)}`;
  }
  throw new Error(`Event ${propName} missing date and dateTime`);
}

function deterministicUuid(seed) {
  const hex = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`.toUpperCase();
}

function eventSortKey(event) {
  const startVal = event.start.dateTime || `${event.start.date}T00:00:00Z`;
  const uid = event.iCalUID || event.id || '';
  return `${startVal}|${uid}`;
}

function shouldIncludeEvent(event, cutoffMs) {
  if (!event || event.status === 'cancelled' || !event.start) return false;
  if (Array.isArray(event.recurrence) && event.recurrence.length > 0) return true;
  const endSource = (event.end && (event.end.dateTime || event.end.date))
    || event.start.dateTime
    || event.start.date;
  const endMs = Date.parse(endSource);
  if (Number.isNaN(endMs)) return true;
  return endMs >= cutoffMs;
}

const PACIFIC_VTIMEZONE = [
  'BEGIN:VTIMEZONE',
  'TZID:America/Los_Angeles',
  'X-LIC-LOCATION:America/Los_Angeles',
  'BEGIN:DAYLIGHT',
  'TZOFFSETFROM:-0800',
  'TZOFFSETTO:-0700',
  'TZNAME:PDT',
  'DTSTART:19700308T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU',
  'END:DAYLIGHT',
  'BEGIN:STANDARD',
  'TZOFFSETFROM:-0700',
  'TZOFFSETTO:-0800',
  'TZNAME:PST',
  'DTSTART:19701101T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU',
  'END:STANDARD',
  'END:VTIMEZONE',
];

function buildIcsFeed(events = [], {
  calendarName = CALENDAR_NAME,
  calendarDescription = CALENDAR_DESCRIPTION,
  timeZone = TIME_ZONE,
  alarmMinutes = DEFAULT_ALARM_MINUTES,
  retentionDays = 30,
  now = new Date(),
} = {}) {
  const cutoffMs = now.getTime() - retentionDays * 24 * 60 * 60 * 1000;
  const activeEvents = events
    .filter(event => shouldIncludeEvent(event, cutoffMs))
    .slice()
    .sort((a, b) => eventSortKey(a).localeCompare(eventSortKey(b)));

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Cafe Herrild//Sunday Coffee Calendar//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcsText(calendarName)}`,
    `X-WR-CALDESC:${escapeIcsText(calendarDescription)}`,
    `X-WR-TIMEZONE:${timeZone}`,
    'REFRESH-INTERVAL;VALUE=DURATION:PT15M',
    'X-PUBLISHED-TTL:PT15M',
    ...PACIFIC_VTIMEZONE,
  ];

  for (const event of activeEvents) {
    const uid = event.iCalUID || `${event.id}@coffee.herrild.net`;
    const dtstamp = formatUtcTimestamp(event.updated || event.created || event.start.dateTime || `${event.start.date}T00:00:00Z`);
    const summary = event.summary || DEFAULT_EVENT_SUMMARY;
    const isAllDay = Boolean(event.start.date && !event.start.dateTime);
    const alarmTrigger = isAllDay ? 'PT8H' : `-PT${alarmMinutes}M`;
    const alarmUid = deterministicUuid(`alarm:${uid}:${alarmTrigger}`);

    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${uid}`);
    lines.push(`DTSTAMP:${dtstamp}`);
    lines.push(formatIcsDateBoundary('DTSTART', event.start));
    if (event.end) {
      lines.push(formatIcsDateBoundary('DTEND', event.end));
    }
    if (Array.isArray(event.recurrence)) {
      for (const rule of event.recurrence) {
        if (typeof rule === 'string' && rule.trim()) {
          lines.push(rule.trim());
        }
      }
    }
    lines.push(`SUMMARY:${escapeIcsText(summary)}`);
    if (event.location) {
      lines.push(`LOCATION:${escapeIcsText(event.location)}`);
    }
    if (event.description) {
      lines.push(`DESCRIPTION:${escapeIcsText(event.description)}`);
    }
    lines.push(`STATUS:${(event.status || 'CONFIRMED').toUpperCase()}`);
    if (typeof event.sequence === 'number') {
      lines.push(`SEQUENCE:${event.sequence}`);
    }
    // Embed VALARM so Apple Calendar fires push notifications when Remove Alerts is off.
    lines.push('BEGIN:VALARM');
    lines.push(`X-WR-ALARMUID:${alarmUid}`);
    lines.push(`UID:${alarmUid}`);
    lines.push('ACTION:DISPLAY');
    lines.push(`TRIGGER;RELATED=START:${alarmTrigger}`);
    lines.push(`DESCRIPTION:${escapeIcsText(summary)}`);
    lines.push('END:VALARM');
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return `${lines.map(foldIcsLine).join('\r\n')}\r\n`;
}

function extractCurrentNotesText(html) {
  const match = html.match(/<!-- COFFEE_NOTES_START -->([\s\S]*?)<!-- COFFEE_NOTES_END -->/);
  if (!match) return '';
  const section = match[1];
  if (/<section\b[^>]*\bhidden\b/.test(section)) return '';
  const paragraphs = [...section.matchAll(/<p>([\s\S]*?)<\/p>/g)].map(m => m[1]
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .trim());
  return paragraphs.filter(Boolean).join('\n\n');
}

async function runCli() {
  const command = process.argv[2];
  const saJson = process.env.CAFE_HERRILD_CALENDAR_SA_JSON;
  const calendarId = process.env.CAFE_HERRILD_CALENDAR_ID || CALENDAR_ID;
  const outputPath = process.env.COFFEE_ICS_PATH || path.join(__dirname, 'coffee.ics');

  if (!saJson) {
    console.log('ℹ️ CAFE_HERRILD_CALENDAR_SA_JSON not set; skipping Google Calendar sync.');
    return;
  }

  const accessToken = await getAccessToken(saJson);

  if (command === 'sync-status') {
    const branchDate = process.env.BRANCH_DATE;
    const coffeeStatus = process.env.COFFEE_STATUS === 'true';
    if (!branchDate) {
      throw new Error('BRANCH_DATE environment variable is required for sync-status');
    }
    let notes = '';
    const htmlPath = path.join(__dirname, 'index.html');
    if (fs.existsSync(htmlPath)) {
      notes = extractCurrentNotesText(fs.readFileSync(htmlPath, 'utf8'));
    }
    const result = await syncSundayCoffeeEvent({
      accessToken,
      calendarId,
      branchDate,
      coffeeStatus,
      notes,
    });
    console.log(`✅ Google Calendar sync (${branchDate}, status=${coffeeStatus ? 'ON' : 'OFF'}):`, result.action);
  } else if (command !== 'export-ics') {
    throw new Error(`Unknown command "${command}". Expected "sync-status" or "export-ics".`);
  }

  const events = await listCalendarEvents({ accessToken, calendarId });
  const ics = buildIcsFeed(events);
  fs.writeFileSync(outputPath, ics, 'utf8');
  console.log(`✅ Exported ${events.length} event(s) to ${path.basename(outputPath)}`);
}

if (require.main === module) {
  runCli().catch(err => {
    console.error('❌ Calendar sync failed:', err.message);
    process.exit(1);
  });
}

module.exports = {
  CALENDAR_ID,
  CALENDAR_NAME,
  TIME_ZONE,
  getTimeZoneOffsetString,
  buildSundayEventBody,
  getAccessToken,
  syncSundayCoffeeEvent,
  listCalendarEvents,
  escapeIcsText,
  foldIcsLine,
  buildIcsFeed,
  extractCurrentNotesText,
};
