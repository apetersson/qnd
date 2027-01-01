// Run with: node deepseek-clock/pricing.test.cjs
// Exercise the actual inline schedule functions, without a DOM or a duplicate engine.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'pricing.json'), 'utf8'));
const CURRENT_VERIFIED_AT = config.profiles.find(p => p.slug === 'deepseek').verifiedAt;
const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(match => match[1]);
for (const source of scripts) new vm.Script(source);
const source = scripts.find(source => source.includes('function periodKeyAt('));
assert.ok(source, 'Inline pricing engine must exist');
function declaration(name) {
  const start = source.indexOf(`    function ${name}(`);
  assert.ok(start >= 0, `Missing ${name}`);
  const end = source.indexOf('\n    }', start);
  assert.ok(end > start);
  return source.slice(start, end + 6);
}
const functions = [
  'isResetProfile', 'validResetInstant', 'scheduleFormatter', 'zonedParts',
  'scheduleParts', 'scheduleDayParts', 'dateKeyInTimeZone', 'parseClockMinutes',
  'scheduleHasDay', 'isPublicHoliday', 'isPublicWorkday', 'calendarDateNumber', 'isoDateNumber',
  'matchesScheduleWindow', 'isScheduleOffDay', 'isPeak', 'overridePeriodKey',
  'periodKeyAt', 'availableProfiles', 'validatePricingConfig', 'nextBoundary', 'pricingPeriodsBetween',
  'outlookPeriods', 'isSpecialPeriodKey', 'drawNext24', 'formatWindow', 'sameLocalDate',
  'intervalsBetween', 'specialIntervalsBetween', 'formatLocalTimestamp',
  'formatDataUpdated', 'formatVerifiedAt', 'formatProfileUpdatedAt'
];
const context = vm.createContext({ config });
vm.runInContext(`
  const MINUTE = 60000, HOUR = 3600000, DAY = 24 * HOUR;
  const el = { track: {}, windows: {} };
  const fmtTime = new Intl.DateTimeFormat('en', { hour: '2-digit', minute: '2-digit' });
  const fmtShortDate = new Intl.DateTimeFormat('en', { weekday: 'short', month: 'short', day: 'numeric' });
  const WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const scheduleFormatterCache = new Map();
  const DATE_ONLY_PATTERN = /^(\\d{4})-(\\d{2})-(\\d{2})$/;
  const TIMESTAMP_PATTERN = /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,3})?)?(?:Z|[+-]\\d{2}:\\d{2})$/;
  const DATA_UPDATED_PLACEHOLDER = 'Pricing data last updated: --';
  let activeProfile;
  ${functions.map(declaration).join('\n')}
  validatePricingConfig(config);
  function sample(slug, instant) {
    activeProfile = config.profiles.find(profile => profile.slug === slug);
    if (!activeProfile) throw new Error('Unknown profile: ' + slug);
    const key = periodKeyAt(new Date(instant));
    return { key, badge: activeProfile.periods[key].badge };
  }
  function renderedOutlook(slug, instant) {
    sample(slug, instant);
    const now = new Date(instant);
    drawNext24(now);
    return { periods: outlookPeriods(now), html: el.windows.innerHTML, track: el.track.innerHTML };
  }
  function campaignArc(slug, instant) {
    sample(slug, instant);
    const now = new Date(instant);
    return specialIntervalsBetween(now, new Date(now.getTime() + DAY));
  }
`, context);
function sample(slug, instant) {
  return context.sample(slug, instant);
}

test('New OpenRouter clocks match official endpoint snapshots and inclusive/exclusive UTC boundaries', () => {
  const audit = JSON.parse(fs.readFileSync(path.join(__dirname, 'research/2026-11-10-discovery.json'), 'utf8'));
  const expected = {
    'openrouter-tencent-hy3': '0.625× peak',
    'openrouter-tencent-hy4-preview': '0.9× peak',
    'openrouter-minimax-m3-1-flash': '0.5× peak',
    'openrouter-alibaba-deepseek-v4-1-flash': '0.5× peak'
  };
  assert.equal(audit.sourceSnapshots.length, 4);
  const minuteOf = hhmm => Math.floor(hhmm / 100) * 60 + hhmm % 100;
  for (const snapshot of audit.sourceSnapshots) {
    const p = config.profiles.find(p => p.id === snapshot.profileId);
    assert.equal(p.source, snapshot.url);
    if (p.id === 'openrouter-alibaba-deepseek-v4-1-flash') continue;
    if (p.id.startsWith('openrouter-tencent-')) {
      assert.equal(p.enabled, false);
      assert.match(p.disabledReason, /endpoint catalog is empty/);
      continue;
    }
    assert.notEqual(p.enabled, false);
    assert.equal(p.schedule.timeZone, 'UTC');
    assert.deepEqual(p.schedule.peakDays, [0, 1, 2, 3, 4, 5, 6]);
    assert.deepEqual(p.routing, { only: [snapshot.endpoint.tag], allow_fallbacks: false });
    assert.ok(p.policyNote.includes(snapshot.modelId));
    assert.ok(p.policyNote.includes(snapshot.endpoint.tag));
    assert.match(p.policyNote, /not other|not.*direct API/);
    assert.match(p.policyNote, /effective.end dates are not published/);
    assert.equal(p.schedule.publicHolidayDates, undefined);
    assert.equal(p.schedule.overrides, undefined, 'No model-created timestamp is invented as effective time');
    const rows = snapshot.endpoint.pricing.overrides;
    const low = rows.reduce((a, b) => +a.prompt < +b.prompt ? a : b);
    const high = rows.reduce((a, b) => +a.prompt > +b.prompt ? a : b);
    const ratio = parseFloat(expected[p.id]);
    for (const field of ['prompt', 'completion', 'input_cache_read']) {
      assert.ok(Math.abs(+low[field] / +high[field] - ratio) < 1e-10);
    }
    assert.equal(p.periods.offPeak.badge, expected[p.id]);
    for (const row of rows) {
      assert.equal(row.utc_days, undefined, 'Official source applies daily');
      const key = row === low ? 'offPeak' : 'peak';
      for (const day of [10, 14, 15]) {
        const start = Date.UTC(2026, 10, day) + minuteOf(row.utc_start) * 60000;
        const duration = (minuteOf(row.utc_end) - minuteOf(row.utc_start) + 1440) % 1440;
        const end = start + duration * 60000;
        assert.equal(sample(p.slug, new Date(start).toISOString()).key, key);
        assert.equal(sample(p.slug, new Date(end - 1).toISOString()).key, key);
        assert.notEqual(sample(p.slug, new Date(start - 1).toISOString()).key, key);
        assert.notEqual(sample(p.slug, new Date(end).toISOString()).key, key);
      }
    }
  }
});

test('OpenRouter Flash 1214 routes and the revalidated undated Alibaba route use weekday UTC peaks', () => {
  const cases = [
    { slug: 'openrouter-deepseek-alibaba', modelId: 'deepseek/deepseek-v4.1-flash', tag: 'alibaba', peak: '0.18/0.0036/0.72', offPeak: '0.09/0.0018/0.36' },
    { slug: 'openrouter-deepseek-1214-deepseek', modelId: 'deepseek/deepseek-v4.1-flash-1214', tag: 'deepseek', peak: '0.30/0.006/1.20', offPeak: '0.15/0.003/0.60' },
    { slug: 'openrouter-deepseek-1214-alibaba', modelId: 'deepseek/deepseek-v4.1-flash-1214', tag: 'alibaba', peak: '0.33/0.0066/1.32', offPeak: '0.165/0.0033/0.66' }
  ];
  for (const c of cases) {
    const p = config.profiles.find(profile => profile.slug === c.slug);
    assert.ok(p, c.slug);
    assert.equal(p.verifiedAt, CURRENT_VERIFIED_AT, c.slug);
    assert.equal(p.source, 'https://openrouter.ai/api/v1/models/' + c.modelId + '/endpoints', c.slug);
    assert.deepEqual(p.routing, { only: [c.tag], allow_fallbacks: false }, c.slug);
    assert.equal(p.schedule.timeZone, 'UTC', c.slug);
    assert.deepEqual(p.schedule.peakDays, [1, 2, 3, 4, 5], c.slug);
    assert.deepEqual(p.schedule.peakWindows, [{ start: '01:00', end: '04:00' }, { start: '06:00', end: '10:00' }], c.slug);
    assert.equal(p.schedule.publicHolidayDates, undefined, c.slug);
    assert.equal(p.schedule.overrides, undefined, c.slug);
    assert.ok(p.policyNote.includes(c.modelId), c.slug);
    assert.ok(p.policyNote.includes(c.tag), c.slug);
    assert.match(p.policyNote, /weekdays only/, c.slug);
    assert.match(p.policyNote, /no public-holiday exception/, c.slug);
    assert.match(p.policyNote, /half-open/, c.slug);
    assert.match(p.policyNote, /at the request instant/, c.slug);
    assert.ok(p.policyNote.includes('peak ' + c.peak), c.slug);
    assert.ok(p.policyNote.includes('off-peak ' + c.offPeak), c.slug);
    assert.equal(p.periods.offPeak.badge, '0.5× peak', c.slug);
    for (const [time, key] of [['00:59:59', 'offPeak'], ['01:00:00', 'peak'], ['03:59:59', 'peak'], ['04:00:00', 'offPeak'], ['05:59:59', 'offPeak'], ['06:00:00', 'peak'], ['09:59:59', 'peak'], ['10:00:00', 'offPeak'], ['23:59:59', 'offPeak']]) {
      assert.equal(sample(p.slug, '2026-12-28T' + time + 'Z').key, key, c.slug + ' Monday ' + time);
    }
    assert.equal(sample(p.slug, '2026-12-26T02:00:00Z').key, 'offPeak', c.slug + ' Saturday');
    assert.equal(sample(p.slug, '2026-12-27T07:00:00Z').key, 'offPeak', c.slug + ' Sunday');
    assert.equal(sample(p.slug, '2027-01-01T02:00:00Z').key, 'peak', c.slug + ' weekday without a holiday exception');
  }
});

test('Bumo uses split UTC+8 weekday peaks and full off-peak weekends', () => {
  const profile = config.profiles.find(p => p.slug === 'bumo');
  assert.ok(profile.policyNote.includes('deepseek/deepseek-v4.1-flash-1017-discount'));
  assert.ok(profile.policyNote.includes('1.20/0.024/4.80 vs 0.60/0.012/2.40'));
  for (const [time, key] of [['00:59:59', 'offPeak'], ['01:00:00', 'peak'], ['04:00:00', 'offPeak'], ['06:00:00', 'peak'], ['10:00:00', 'offPeak']]) {
    assert.equal(sample('bumo', `2026-12-15T${time}Z`).key, key);
  }
  assert.equal(sample('bumo', '2026-12-19T06:00:00Z').key, 'offPeak');
});

test('Volcengine uses completion-time weekday peaks, not inherited holidays or cache-storage discounts', () => {
  const p = config.profiles.find(p => p.slug === 'volcengine');
  assert.equal(p.verifiedAt, CURRENT_VERIFIED_AT);
  assert.match(p.model, /1214/);
  assert.match(p.policyNote, /deepseek-v4-1-flash-261214/);
  assert.match(p.policyNote, /deepseek-v4-1-flash-economy-261214/);
  assert.match(p.policyNote, /launched 2026-12-15/);
  assert.match(p.policyNote, /prices align with the previous version/);
  assert.match(p.policyNote, /request completion time, not submission/);
  assert.match(p.policyNote, /cache storage stays CNY 0.017/);
  assert.match(p.policyNote, /not other DeepSeek models, low-priority inference or Batch/);
  for (const [time, key] of [['08:59:59', 'offPeak'], ['09:00:00', 'peak'], ['11:59:59', 'peak'], ['12:00:00', 'offPeak'], ['13:59:59', 'offPeak'], ['14:00:00', 'peak'], ['17:59:59', 'peak'], ['18:00:00', 'offPeak']]) {
    assert.equal(sample('volcengine', '2026-11-10T' + time + '+08:00').key, key);
  }
  for (const date of ['2026-11-14', '2026-11-15']) assert.equal(sample('volcengine', date + 'T10:00:00+08:00').key, 'offPeak');
  assert.equal(sample('volcengine', '2027-01-01T10:00:00+08:00').key, 'peak');
  assert.equal(p.schedule.publicHolidayDates, undefined);
  const view = context.renderedOutlook('volcengine', '2026-11-10T08:00:00+08:00');
  assert.match(view.html, /completion time, not request submission/);
  assert.match(p.periods.peak.status, /if completed now/);
});

test('Qiniu enterprise discounts subscription points daily at 18:00–08:00 Beijing', () => {
  const p = config.profiles.find(p => p.slug === 'qiniu-token-plan');
  assert.match(p.policyNote, /dedicated subscription API key/);
  assert.match(p.policyNote, /not a universal CNY token price or pay-as-you-go discount/);
  assert.match(p.policyNote, /do not extend the offer to every model/);
  assert.match(p.policyNote, /deepseek-v4.1-flash-1214/);
  assert.match(p.model, /1214/);
  assert.equal(p.verifiedAt, CURRENT_VERIFIED_AT);
  for (const date of ['2026-11-10', '2026-11-14', '2027-01-01']) {
    for (const [time, badge] of [['00:00:00', '0.3× points'], ['07:59:59', '0.3× points'], ['08:00:00', '1× points'], ['17:59:59', '1× points'], ['18:00:00', '0.3× points']]) {
      assert.equal(sample(p.slug, date + 'T' + time + '+08:00').badge, badge);
    }
  }
  assert.equal(sample(p.slug, '2026-11-10T11:00:00+01:00').badge, '0.3× points');
  assert.equal(sample(p.slug, '2026-07-10T12:00:00+02:00').badge, '0.3× points');
  const view = context.renderedOutlook(p.slug, '2026-11-10T17:00:00+08:00');
  assert.equal(view.periods[0].end.toISOString(), '2026-11-10T10:00:00.000Z');
  assert.equal(view.periods[1].end.toISOString(), '2026-11-11T00:00:00.000Z');
});

test('Pareto clearly qualifies its normal-week clock and does not invent holiday dates', () => {
  const p = config.profiles.find(p => p.slug === 'pareto');
  assert.match(p.policyNote, /time.*accepts the request|when Pareto accepts the request/);
  assert.match(p.policyNote, /can overstate peak pricing on those holidays/);
  assert.match(p.kicker, /holiday exceptions unverified/);
  assert.match(p.periods.peak.status, /holiday exceptions unverified/);
  assert.equal(p.schedule.publicHolidayDates, undefined);
  for (const [time, key] of [['00:59:59', 'offPeak'], ['01:00:00', 'peak'], ['04:00:00', 'offPeak'], ['06:00:00', 'peak'], ['10:00:00', 'offPeak']]) {
    assert.equal(sample(p.slug, '2026-11-10T' + time + 'Z').key, key);
  }
  assert.equal(sample(p.slug, '2026-11-14T02:00:00Z').key, 'offPeak');
});

test('Recovered AIHubMix catalog data retains visible route and conflicting-rate qualifications', () => {
  const p = config.profiles.find(p => p.slug === 'aihubmix');
  assert.equal(sample('aihubmix', '2026-11-14T02:00:00Z').badge, '≈2×');
  assert.equal(sample('aihubmix', '2026-11-14T04:00:00Z').badge, '1×');
  assert.match(p.policyNote, /top-level prices.*conflict with those tier defaults/);
  assert.match(p.policyNote, /chosen-route price guarantee is unverified/);
  assert.equal(p.verifiedAt, CURRENT_VERIFIED_AT);
});

test('Visible caveats preserve B.AI date-only starts and Tencent reception-time semantics', () => {
  for (const slug of ['bai-glm52', 'bai-glm53']) {
    const p = config.profiles.find(p => p.slug === slug);
    assert.match(p.policyNote, /not an exact hour or time zone/);
    assert.match(p.policyNote, /assumption, not a verified effective instant/);
  }
  for (const slug of ['tencent', 'tencent-v4-ga']) {
    const p = config.profiles.find(p => p.slug === slug);
    assert.match(p.source, /78937$/);
    assert.match(p.policyNote, /request reception time, not completion/);
    assert.equal(p.product, 'TokenHub API · listed token prices');
    assert.doesNotMatch(p.periods.peak.badge, /credits/);
    assert.doesNotMatch(p.policyNote, /Enterprise Pro Plan only/);
  }
});

test('Zabio windows distinguish direct and Alibaba pricing, including holidays', () => {
  for (const [slug, start, end] of [['zabio-deepseek', '01:00:00', '04:00:00'], ['zabio-alibaba', '00:00:00', '14:00:00']]) {
    assert.equal(sample(slug, `2026-11-25T${start}Z`).key, 'peak');
    assert.equal(sample(slug, `2026-11-25T${end}Z`).badge, '0.5× list');
    assert.equal(sample(slug, `2027-01-01T${start}Z`).key, 'offPeak');
  }
  assert.equal(sample('zabio-alibaba', '2026-11-28T09:00:00Z').key, 'peak');
  assert.equal(sample('zabio-deepseek', '2026-11-28T09:00:00Z').key, 'offPeak');
});

test('Z.ai GLM-5.4 follows weekday Singapore credit boundaries', () => {
  for (const [instant, badge] of [['2026-12-08T05:59:59Z', '0.5×'], ['2026-12-08T06:00:00Z', '1×'], ['2026-12-08T10:00:00Z', '0.5×'], ['2026-12-12T07:00:00Z', '0.5×']]) {
    assert.equal(sample('zai-glm54', instant).badge, badge);
  }
  const flash = config.profiles.find(p => p.slug === 'zai-glm53-flash').policyNote;
  assert.match(flash, /from Nov 24, 2026 to January 31, 2027/);
  assert.match(flash, /whether this stacks/);
});

test('Tencent personal Flash promotions extend to Jan 8 2027 noon; Pro 0813 has a 7折 window', () => {
  const flash = 'tencent-personal-flash';
  const flash1214 = 'tencent-personal-flash-1214';
  assert.equal(sample(flash, '2026-12-04T00:00:00+08:00').badge, '0.15× peak');
  assert.equal(sample(flash, '2026-12-15T00:00:00+08:00').badge, '0.15× peak');
  assert.equal(sample(flash, '2026-12-21T11:59:59+08:00').badge, '0.15× peak');
  assert.equal(sample(flash, '2026-12-21T12:00:00+08:00').badge, '3折');
  assert.equal(sample(flash, '2026-12-31T11:59:59+08:00').badge, '3折');
  assert.equal(sample(flash, '2026-12-31T12:00:00+08:00').badge, '3折');
  assert.equal(sample(flash, '2027-01-08T11:59:59+08:00').badge, '3折');
  assert.equal(sample(flash, '2027-01-08T12:00:00+08:00').badge, '0.5× peak');
  assert.equal(sample(flash1214, '2026-12-14T23:59:59+08:00').badge, '0.5× peak');
  assert.equal(sample(flash1214, '2026-12-14T23:59:59+08:00').key, 'offPeak');
  assert.equal(sample(flash1214, '2026-12-15T00:00:00+08:00').badge, '3折');
  assert.equal(sample(flash1214, '2027-01-08T11:59:59+08:00').badge, '3折');
  assert.equal(sample(flash1214, '2027-01-08T12:00:00+08:00').badge, '0.5× peak');
  assert.equal(sample('tencent-personal-pro-0813', '2026-12-03T23:59:59+08:00').badge, '0.5× peak');
  assert.equal(sample('tencent-personal-pro-0813', '2026-12-04T00:00:00+08:00').badge, '0.35× peak');
  assert.equal(sample('tencent-personal-pro-0813', '2027-01-08T11:59:59+08:00').badge, '0.35× peak');
  assert.equal(sample('tencent-personal-pro-0813', '2027-01-08T12:00:00+08:00').badge, '0.5× peak');
  assert.equal(sample('tencent-personal-flash-direct', '2026-12-15T11:59:59+08:00').badge, '1× peak');
  assert.match(config.profiles.find(p => p.slug === 'tencent-personal-flash-direct').policyNote, /Vendor-direct Flash 1214/);
  assert.match(config.profiles.find(p => p.slug === flash).policyNote, /Dec 21 12:00 to Jan 8 12:00 Beijing: 3折/);
  assert.match(config.profiles.find(p => p.slug === flash).policyNote, /cloud\.tencent\.cn\/document\/product\/1823\/140042/);
});

test('Sference uses Berlin local time in winter and summer', () => {
  for (const [date, hour] of [['2026-11-22', 21], ['2026-07-19', 20]]) {
    const start = Date.parse(`${date}T${hour}:00:00Z`);
    const at = delta => sample('sference', new Date(start + delta).toISOString()).key;
    assert.equal(at(-1), 'peak');
    assert.equal(at(0), 'offPeak');
    assert.equal(at(8 * 3600000 - 1), 'offPeak');
    assert.equal(at(8 * 3600000), 'peak');
  }
});

test('Tencent ADP uses weekday Beijing peaks and PU rates', () => {
  for (const [day, time, key] of [[20, '08:59:59', 'offPeak'], [20, '09:00:00', 'peak'], [20, '12:00:00', 'offPeak'], [20, '14:00:00', 'peak'], [20, '18:00:00', 'offPeak'], [21, '09:00:00', 'offPeak']]) {
    assert.equal(sample('tencent-adp', `2026-11-${day}T${time}+08:00`).key, key);
  }
  assert.equal(sample('tencent-adp', '2026-11-21T09:00:00+08:00').badge, '0.5× peak');
});

test('Turing settlement-time tariffs use route-specific Beijing windows', () => {
  for (const [day, time, weekday, dashscope] of [
    ['20', '08:59:59', 'offPeak', 'peak'], ['20', '09:00:00', 'peak', 'peak'],
    ['20', '12:00:00', 'offPeak', 'peak'], ['20', '14:00:00', 'peak', 'peak'],
    ['20', '18:00:00', 'offPeak', 'peak'], ['20', '22:00:00', 'offPeak', 'offPeak'],
    ['21', '07:59:59', 'offPeak', 'offPeak'], ['21', '08:00:00', 'offPeak', 'peak']
  ]) {
    const instant = `2026-11-${day}T${time}+08:00`;
    assert.equal(sample('turing-weekday', instant).key, weekday);
    assert.equal(sample('turing-dashscope', instant).key, dashscope);
  }
});

test('JSON and inline JavaScript parse; profiles and URL slugs are unique', () => {
  assert.equal(new Set(config.profiles.map(p => p.id)).size, config.profiles.length);
  assert.equal(new Set(config.profiles.map(p => p.slug)).size, config.profiles.length);
  assert.ok(config.profiles.some(p => p.id === config.defaultProfile));
  for (const p of config.profiles) {
    assert.match(p.verifiedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    if (p.kind !== 'reset') new Intl.DateTimeFormat('en', { timeZone: p.schedule.timeZone });
  }
});

for (const [model, standard, discounted] of [['max', '0.5× credits', '0.2× credits'], ['plus', '0.1× credits', '0.04× credits']]) {
  const slug = model === 'max' ? 'qoder-qwen38-max' : 'qoder-qwen37-plus';
  test(`${slug}: Service Account windows match current Max and historical Plus terms`, () => {
    for (const date of ['2026-10-02', '2026-10-03']) {
      for (const [time, badge] of [['00:59:59', standard], ['01:00:00', discounted], ['06:59:59', discounted], ['07:00:00', standard], ['22:00:00', standard]]) {
        assert.equal(sample(slug + '-service-account', `${model === 'max' ? (date === '2026-10-02' ? '2026-11-21' : '2026-11-22') : date}T${time}+08:00`).badge, model === 'max' ? discounted : badge, time);
      }
    }
    assert.equal(sample(slug, '2026-10-02T22:00:00+08:00').badge, discounted);
    assert.equal(sample(slug, '2026-10-02T07:00:00+08:00').badge, discounted);
    assert.equal(sample(slug, '2026-10-02T08:00:00+08:00').badge, standard);
  });
}

test('Qoder CN Flash remains free after the superseded September deadline', () => {
  assert.equal(sample('qoder-qwen38-flash', '2026-09-18T09:59:59+08:00').badge, '0.1× credits');
  for (const instant of ['2026-09-18T10:00:00+08:00', '2026-10-01T00:00:00+08:00', '2026-10-02T12:00:00+08:00']) {
    assert.equal(sample('qoder-qwen38-flash', instant).badge, 'Free');
  }
  const profile = config.profiles.find(p => p.slug === 'qoder-qwen38-flash');
  assert.equal(profile.provider, 'Qoder CN');
  assert.match(profile.schedule.sourceNote, /Teams and Enterprise editions are excluded/);
  assert.equal(profile.schedule.overrides[0].endAt, '2026-11-07T00:00:00+08:00');
});

test('Open-ended offers never display the search horizon as a campaign end', () => {
  const result = context.renderedOutlook('bai-qwen38-flash', '2027-01-05T12:00:00+08:00');
  assert.equal(result.periods.length, 1);
  assert.equal(result.periods[0].hasKnownEnd, false);
  assert.match(result.html, /Now · Campaign · 70%/);
  assert.doesNotMatch(result.html, /h remaining|Oct 11|Oct 3/);
  assert.match(result.track, /width:100%/);
  const arcs = context.campaignArc('bai-qwen38-flash', '2027-01-05T12:00:00+08:00');
  assert.equal(arcs.length, 1);
  assert.equal(arcs[0].end - arcs[0].start, 24 * 3600000);
  assert.equal(arcs[0].actualEnd, null);
});

test('Finite offers still show their actual end beyond the 24-hour viewport', () => {
  const result = context.renderedOutlook('baidu-qianfan-glm53', '2026-10-02T12:00:00+08:00');
  assert.equal(result.periods[0].hasKnownEnd, true);
  assert.equal(result.periods[0].end.toISOString(), '2026-10-07T16:00:00.000Z');
  assert.match(result.html, /h remaining/);
});

test('Alibaba Global API uses billing-time day/night list-price discounts', () => {
  for (const date of ['2026-10-02', '2026-10-03']) {
    for (const [time, badge] of [['07:59:59', '0.4× list'], ['08:00:00', '0.8× list'], ['21:59:59', '0.8× list'], ['22:00:00', '0.4× list']]) {
      assert.equal(sample('alibaba-qwen37-plus-api', `${date}T${time}+08:00`).badge, badge);
    }
  }
  const profile = config.profiles.find(p => p.slug === 'alibaba-qwen37-plus-api');
  assert.match(profile.schedule.sourceNote, /excludes regional deployments and the dated/);
});

test('2027 Chinese holidays suppress only DeepSeek and B.AI weekday peaks', () => {
  const dates = ['2027-01-01', '2027-02-05', '2027-02-08', '2027-02-12', '2027-04-05', '2027-05-03', '2027-05-05', '2027-06-09', '2027-09-15', '2027-10-01', '2027-10-07'];
  for (const date of dates) {
    assert.equal(sample('deepseek', date + 'T09:00:00+08:00').key, 'offPeak', date);
    assert.equal(sample('bai', date + 'T09:00:00+08:00').badge, '0.5× off-peak', date);
    assert.equal(sample('bai-v4-pro', date + 'T09:00:00+08:00').key, 'offPeak', date);
  }
  for (const date of ['2027-01-04', '2027-02-04', '2027-02-15', '2027-04-06', '2027-05-06', '2027-06-10', '2027-09-16', '2027-10-08']) {
    assert.equal(sample('deepseek', date + 'T09:00:00+08:00').key, 'peak', date);
    assert.equal(sample('bai-v4-pro', date + 'T09:00:00+08:00').key, 'peak', date);
  }
  for (const date of ['2027-01-31', '2027-02-14', '2027-05-08', '2027-09-26', '2027-10-09']) {
    assert.equal(sample('deepseek', date + 'T09:00:00+08:00').key, 'offPeak', date);
  }
  for (const p of config.profiles.filter(p => p.schedule?.publicHolidayDates)) {
    assert.equal(p.schedule.publicHolidayDates.filter(date => date.startsWith('2027-')).length, 29);
    assert.equal(new Set(p.schedule.publicHolidayDates).size, p.schedule.publicHolidayDates.length);
  }
});

test('DeepSeek holiday ends October 7; weekends stay off-peak', () => {
  assert.equal(sample('deepseek', '2026-10-07T09:30:00+08:00').key, 'offPeak');
  assert.equal(sample('deepseek', '2026-10-08T09:00:00+08:00').key, 'peak');
  assert.equal(sample('deepseek', '2026-10-08T12:00:00+08:00').key, 'offPeak');
  assert.equal(sample('deepseek', '2026-10-10T09:30:00+08:00').key, 'offPeak');
  assert.equal(sample('tencent', '2026-10-07T09:30:00+08:00').key, 'peak');
});

test('Z.ai all-day discount and Baidu campaign stop after October 7', () => {
  assert.equal(sample('zai', '2026-10-07T14:00:00+08:00').key, 'promotion');
  assert.equal(sample('zai', '2026-10-08T14:00:00+08:00').key, 'peak');
  assert.equal(sample('baidu-qianfan-glm53', '2026-10-07T23:59:59+08:00').key, 'campaign');
  assert.equal(sample('baidu-qianfan-glm53', '2026-10-08T00:00:00+08:00').key, 'peak');
  assert.equal(sample('zai-glm53-flash', '2026-10-02T23:00:00+08:00').key, 'campaign');
  assert.match(config.profiles.find(p => p.slug === 'zai-glm53-flash').periods.campaign.detail, /AutoClaw/);
});

test('Unverified routing is not newly date-stamped; retired names are not advertised', () => {
  assert.equal(config.profiles.find(p => p.slug === 'aihubmix').verifiedAt, CURRENT_VERIFIED_AT);
  assert.equal(config.profiles.find(p => p.slug === 'ollama').model, 'DeepSeek V4.1 Flash / V4 Pro');
  assert.match(config.profiles.find(p => p.slug === 'ollama').schedule.sourceNote, /retired Sep 25, 2026/);
  assert.doesNotMatch(config.profiles.find(p => p.slug === 'deepseek').model, /alias routed/);
});

test('B.AI October 4 offers switch at exactly 10:00 SGT, not at midnight', () => {
  for (const instant of ['2026-10-03T17:00:00+08:00', '2026-10-04T00:00:00+08:00', '2026-10-04T09:59:59.999+08:00']) {
    assert.equal(sample('bai', instant).key, 'campaign30');
    assert.equal(sample('bai-glm53-flash', instant).badge, '0.3× base');
  }
  for (const instant of ['2026-10-04T10:00:00+08:00', '2026-10-04T02:00:00Z', '2026-10-04T04:00:00+02:00']) {
    assert.equal(sample('bai', instant).badge, '0.6× off-peak');
    assert.equal(sample('bai-glm53-flash', instant).badge, '0.7× base');
  }
  assert.equal(sample('bai', '2026-09-25T14:59:59+08:00').key, 'campaign10');
  assert.equal(sample('bai', '2026-09-25T15:00:00+08:00').key, 'campaign30');
});

test('B.AI 60% offer retains peak/off-peak phases and holiday/weekend exceptions', () => {
  for (const instant of ['2026-10-04T10:30:00+08:00', '2026-10-07T09:30:00+08:00', '2026-10-10T09:30:00+08:00']) {
    assert.equal(sample('bai', instant).key, 'campaign60OffPeak');
  }
  for (const [time, expected] of [
    ['08:59:59', 'campaign60OffPeak'], ['09:00:00', 'campaign60Peak'],
    ['11:59:59', 'campaign60Peak'], ['12:00:00', 'campaign60OffPeak'],
    ['13:59:59', 'campaign60OffPeak'], ['14:00:00', 'campaign60Peak'],
    ['17:59:59', 'campaign60Peak'], ['18:00:00', 'campaign60OffPeak']
  ]) {
    assert.equal(sample('bai', `2026-10-08T${time}+08:00`).key, expected, time);
  }
  assert.equal(sample('bai-v4-pro', '2026-10-08T09:00:00+08:00').badge, '2× idle');
});

test('B.AI outlook shows the changeover and does not invent an offer expiry', () => {
  const before = context.renderedOutlook('bai-glm53-flash', '2026-10-04T01:30:00Z');
  assert.equal(before.periods[0].end.toISOString(), '2026-10-04T02:00:00.000Z');
  assert.match(before.html, /0\.3× base/);
  assert.match(before.html, /0\.7× base/);
  const after = context.renderedOutlook('bai-glm53-flash', '2026-11-19T09:00:00Z');
  assert.equal(after.periods.length, 1);
  assert.equal(after.periods[0].hasKnownEnd, false);
  assert.match(after.html, /Now · Campaign · 60%/);
  assert.doesNotMatch(after.html, /h remaining/);
  const flash = context.renderedOutlook('bai', '2026-10-08T08:30:00+08:00');
  assert.match(flash.html, /0\.6× peak/);
  assert.match(flash.html, /0\.6× off-peak/);
});

test('B.AI model-page offers remain scoped and no new offer has an invented end date', () => {
  for (const [slug, rate, source] of [
    ['bai-glm52', '0.6× base', 'https://docs.b.ai/llmservice/models/glm-5-2/'],
    ['bai-glm53', '0.9× base', 'https://docs.b.ai/llmservice/models/glm-5-3/'],
    ['bai-mimo26-flash', '0.1× base'], ['bai-qwen38-flash', '0.3× base'], ['bai-mimo26-pro', '0.5× base']
  ]) {
    assert.equal(sample(slug, '2026-10-04T10:00:00+08:00').badge, rate);
    if (source) assert.equal(config.profiles.find(p => p.slug === slug).source, source);
  }
  for (const slug of ['bai', 'bai-glm53-flash']) {
    const profile = config.profiles.find(p => p.slug === slug);
    assert.doesNotMatch(profile.kicker + ' ' + profile.policyNote, /Oct 3(?:\s|,|$)/);
    const offers = profile.schedule.overrides.filter(o => o.startAt === '2026-11-19T09:53:27+01:00');
    assert.match(profile.policyNote, /not a verified billing cutoff/);
    assert.equal(offers.length, slug === 'bai' ? 2 : 1);
    for (const rule of offers) {
      assert.equal(rule.endAt, undefined);
      assert.equal(rule.endDate, undefined);
    }
  }
});

test('Current B.AI Flash prices preserve the peak and off-peak reference rates', () => {
  const p = config.profiles.find(p => p.slug === 'bai');
  assert.equal(p.verifiedAt, CURRENT_VERIFIED_AT);
  assert.match(p.model, /DeepSeek-V4\.1-Flash-1214/);
  assert.match(p.policyNote, /DeepSeek-V4\.1-Flash-1017 and DeepSeek-V4\.1-Flash-1214/);
  assert.equal(sample('bai', '2026-11-19T09:00:00+08:00').badge, '0.6× peak');
  assert.equal(sample('bai', '2026-11-19T17:00:00+08:00').badge, '0.5× peak');
  assert.equal(sample('bai', '2026-11-19T18:00:00+08:00').badge, '0.5× off-peak');
  assert.equal(sample('bai-glm53-flash', '2026-11-19T09:00:00Z').badge, '0.6× base');
});

test('SiliconFlow CN Flash has half-price tokens at 02:00–08:00 every day', () => {
  for (const date of ['2026-10-04', '2026-10-05', '2026-10-08', '2026-10-10']) {
    for (const [time, key, badge] of [
      ['00:00:00', 'peak', '1×'], ['01:59:59', 'peak', '1×'],
      ['02:00:00', 'offPeak', '0.5×'], ['07:59:59', 'offPeak', '0.5×'],
      ['08:00:00', 'peak', '1×'], ['23:59:59', 'peak', '1×']
    ]) {
      const result = sample('siliconflow', date + 'T' + time + '+08:00');
      assert.equal(result.key, key, date + ' ' + time);
      assert.equal(result.badge, badge);
    }
  }
  assert.equal(sample('siliconflow', '2026-10-04T18:00:00Z').key, 'offPeak');
  assert.equal(sample('siliconflow', '2026-10-04T20:00:00+02:00').key, 'offPeak');
  assert.equal(sample('siliconflow', '2026-10-05T00:00:00Z').key, 'peak');
});

test('SiliconFlow outlook spans midnight with real phase ends and no inherited holidays', () => {
  const profile = config.profiles.find(p => p.slug === 'siliconflow');
  assert.equal(profile.model, 'DeepSeek V4 Flash');
  assert.equal(profile.product, 'CN API');
  assert.equal(profile.schedule.publicHolidayDates, undefined);
  assert.match(profile.schedule.sourceNote, /effective Sep 1, 2026/);
  assert.match(profile.schedule.sourceNote, /no published end date/);
  const result = context.renderedOutlook('siliconflow', '2026-10-04T12:00:00+08:00');
  assert.equal(result.periods[0].end.toISOString(), '2026-10-04T18:00:00.000Z');
  assert.equal(result.periods[1].end.toISOString(), '2026-10-05T00:00:00.000Z');
  assert.equal(result.periods[2].end.toISOString(), '2026-10-05T18:00:00.000Z');
  assert.match(result.html, /50% of the standard input, cached-input and output prices/);
  assert.match(result.html, /0\.5×/);
  // The direct API has holiday/weekend exemptions; this CN route does not.
  assert.equal(sample('deepseek', '2026-10-04T12:00:00+08:00').key, 'offPeak');
  assert.equal(sample('siliconflow', '2026-10-04T12:00:00+08:00').key, 'peak');
});


test('Tencent Enterprise Professional credits use weekday Beijing peaks for eligible DeepSeek models', () => {
  const p = config.profiles.find(p => p.slug === 'tencent-enterprise-professional');
  assert.equal(p.verifiedAt, CURRENT_VERIFIED_AT);
  assert.equal(p.schedule.timeZone, 'Asia/Shanghai');
  assert.deepEqual(p.schedule.peakDays, [1, 2, 3, 4, 5]);
  assert.deepEqual(p.schedule.peakWindows, [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }]);
  assert.equal(p.schedule.publicHolidayDates, undefined);
  for (const [time, key] of [['08:59:59', 'offPeak'], ['09:00:00', 'peak'], ['11:59:59', 'peak'], ['12:00:00', 'offPeak'], ['13:59:59', 'offPeak'], ['14:00:00', 'peak'], ['17:59:59', 'peak'], ['18:00:00', 'offPeak']]) {
    assert.equal(sample(p.slug, '2026-12-21T' + time + '+08:00').key, key, time);
  }
  assert.equal(sample(p.slug, '2026-12-19T10:00:00+08:00').key, 'offPeak');
  assert.equal(sample(p.slug, '2026-12-20T10:00:00+08:00').key, 'offPeak');
  assert.equal(sample(p.slug, '2027-01-01T10:00:00+08:00').key, 'peak');
  assert.match(p.policyNote, /deepseek-v4\.1-flash-1214/);
  assert.match(p.policyNote, /deepseek-v4\.1-flash-1017/);
  assert.match(p.policyNote, /deepseek\/deepseek-flash/);
  assert.match(p.policyNote, /200 uncached-input \/ 4 cache-hit \/ 800 output/);
  assert.match(p.policyNote, /100 \/ 2 \/ 400/);
  assert.match(p.policyNote, /900 \/ 30 \/ 2700/);
  assert.match(p.policyNote, /450 \/ 15 \/ 1350/);
  assert.match(p.policyNote, /request reception time, not completion/);
  assert.match(p.policyNote, /2026-08-29 00:00 Beijing/);
  assert.match(p.policyNote, /2026-09-26 00:00 Beijing/);
  assert.match(p.policyNote, /lists only Hy4/);
  assert.match(p.policyNote, /Nov 4 2026–Mar 31 2027 23:59:59 Beijing promotion lists only Hy4/);
  assert.doesNotMatch(p.policyNote, /Nov 4–Dec 31 2026 23:59:59 Beijing promotion/);
  assert.match(p.schedule.sourceNote, /request reception time/);
});

test('Tencent TokenHub mainland China V4.1 Flash Economy uses weekday Beijing peaks', () => {
  const p = config.profiles.find(p => p.slug === 'tencent-economy');
  assert.ok(p);
  assert.equal(p.id, 'tencent-tokenhub-deepseek-economy');
  assert.equal(p.verifiedAt, CURRENT_VERIFIED_AT);
  assert.equal(p.source, 'https://cloud.tencent.com.cn/document/product/1823/130055');
  assert.equal(p.schedule.timeZone, 'Asia/Shanghai');
  assert.deepEqual(p.schedule.peakDays, [1, 2, 3, 4, 5]);
  assert.deepEqual(p.schedule.peakWindows, [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }]);
  assert.equal(p.schedule.publicHolidayDates, undefined);
  for (const [time, key] of [['08:59:59', 'offPeak'], ['09:00:00', 'peak'], ['11:59:59', 'peak'], ['12:00:00', 'offPeak'], ['13:59:59', 'offPeak'], ['14:00:00', 'peak'], ['17:59:59', 'peak'], ['18:00:00', 'offPeak']]) {
    assert.equal(sample(p.slug, '2026-12-21T' + time + '+08:00').key, key, time);
  }
  assert.equal(sample(p.slug, '2026-12-19T10:00:00+08:00').key, 'offPeak');
  assert.equal(sample(p.slug, '2026-12-20T10:00:00+08:00').key, 'offPeak');
  assert.equal(sample(p.slug, '2027-01-01T10:00:00+08:00').key, 'peak');
  assert.equal(p.periods.peak.badge, '2× off-peak');
  assert.equal(p.periods.offPeak.badge, '1× off-peak');
  assert.match(p.policyNote, /deepseek-v4\.1-flash-economy/);
  assert.match(p.policyNote, /0\.8 \/ 0\.016 \/ 3\.2/);
  assert.match(p.policyNote, /1\.6 \/ 0\.032 \/ 6\.4/);
  assert.match(p.policyNote, /request reception time/);
  assert.match(p.policyNote, /No Chinese-public-holiday exception/);
});

test('SiliconFlow CN V4.1 Flash has half-price tokens daily at 02:00–08:00 Beijing time', () => {
  const p = config.profiles.find(p => p.slug === 'siliconflow-v41-flash');
  assert.equal(p.verifiedAt, CURRENT_VERIFIED_AT);
  assert.equal(p.schedule.timeZone, 'Asia/Shanghai');
  assert.equal(p.schedule.publicHolidayDates, undefined);
  assert.equal(p.model, 'DeepSeek V4.1 Flash 1214');
  for (const date of ['2026-12-26', '2026-12-27']) {
    for (const [time, key, badge] of [
      ['00:00:00', 'peak', '1×'], ['01:59:59', 'peak', '1×'],
      ['02:00:00', 'offPeak', '0.5×'], ['07:59:59', 'offPeak', '0.5×'],
      ['08:00:00', 'peak', '1×'], ['23:59:59', 'peak', '1×']
    ]) {
      const result = sample(p.slug, date + 'T' + time + '+08:00');
      assert.equal(result.key, key, date + ' ' + time);
      assert.equal(result.badge, badge);
    }
  }
  assert.match(p.policyNote, /does not repeat the timezone/);
  assert.match(p.policyNote, /uses Asia\/Shanghai/);
  assert.match(p.policyNote, /1\.00\/0\.02\/4\.00/);
  assert.match(p.policyNote, /2\.00\/0\.04\/8\.00/);
  assert.match(p.policyNote, /deepseek-ai\/DeepSeek-V4\.1-Flash/);
  assert.equal(p.source, 'https://www.siliconflow.cn/pricing');
});

test('iFlytek Spark 5折 for DeepSeek V4.1 Flash ends at 10:00 Beijing on 2027-01-31', () => {
  const p = config.profiles.find(p => p.slug === 'iflytek-deepseek-v41-flash');
  assert.equal(p.verifiedAt, CURRENT_VERIFIED_AT);
  assert.equal(p.temporary, true);
  assert.equal(p.schedule.timeZone, 'Asia/Shanghai');
  assert.equal(p.schedule.overrides.find(o => o.period === 'campaign').endAt, '2027-01-31T10:00:00+08:00');
  assert.equal(sample(p.slug, '2026-12-26T00:00:00+08:00').key, 'campaign');
  assert.equal(sample(p.slug, '2026-12-30T23:59:59+08:00').key, 'campaign');
  assert.equal(sample(p.slug, '2026-12-31T09:59:59+08:00').key, 'campaign');
  assert.equal(sample(p.slug, '2026-12-31T10:00:00+08:00').key, 'campaign');
  assert.equal(sample(p.slug, '2027-01-30T23:59:59+08:00').key, 'campaign');
  assert.equal(sample(p.slug, '2027-01-31T09:59:59+08:00').key, 'campaign');
  assert.equal(sample(p.slug, '2027-01-31T10:00:00+08:00').key, 'peak');
  assert.equal(sample(p.slug, '2026-12-25T23:59:59+08:00').key, 'peak');
  assert.equal(sample(p.slug, '2027-01-31T02:00:00Z').key, 'peak');
  assert.match(p.policyNote, /xopdeepseek41flash1214/);
  assert.match(p.policyNote, /xopdeepseek41flash1017/);
  assert.match(p.policyNote, /2027-01-31 10:00 Beijing/);
  assert.doesNotMatch(p.policyNote, /2026-12-31 10:00 Beijing/);
  assert.match(p.policyNote, /no promotion start date/);
  assert.match(p.policyNote, /audit date/);
  assert.match(p.kicker, /5折 until 2027-01-31 10:00 Beijing/);
});

test('TokenDance Flash 1214 uses weekday Beijing peaks and agentuniverse discounted rates', () => {
  const p = config.profiles.find(p => p.slug === 'tokendance-v41-flash-1214');
  assert.equal(p.verifiedAt, CURRENT_VERIFIED_AT);
  assert.equal(p.schedule.timeZone, 'Asia/Shanghai');
  assert.deepEqual(p.schedule.peakDays, [1, 2, 3, 4, 5]);
  assert.deepEqual(p.schedule.peakWindows, [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }]);
  assert.equal(p.schedule.publicHolidayDates, undefined);
  for (const [time, key] of [['08:59:59', 'offPeak'], ['09:00:00', 'peak'], ['11:59:59', 'peak'], ['12:00:00', 'offPeak'], ['13:59:59', 'offPeak'], ['14:00:00', 'peak'], ['17:59:59', 'peak'], ['18:00:00', 'offPeak']]) {
    assert.equal(sample(p.slug, '2026-12-21T' + time + '+08:00').key, key, time);
  }
  assert.equal(sample(p.slug, '2026-12-19T10:00:00+08:00').key, 'offPeak');
  assert.equal(sample(p.slug, '2026-12-20T10:00:00+08:00').key, 'offPeak');
  assert.equal(sample(p.slug, '2027-01-01T10:00:00+08:00').key, 'peak');
  assert.match(p.policyNote, /agentuniverse/);
  assert.match(p.policyNote, /ark/);
  assert.match(p.policyNote, /deepseek/);
  assert.match(p.policyNote, /lists three routes/);
  assert.match(p.policyNote, /Monday–Friday/);
  assert.match(p.policyNote, /no Chinese-public-holiday exception/);
  assert.match(p.policyNote, /agentuniverse route currently shows a 20% discount/);
  assert.match(p.policyNote, /1\.60 \/ 0\.032 \/ 6\.40/);
  assert.match(p.policyNote, /0\.80 \/ 0\.016 \/ 3\.20/);
  assert.match(p.policyNote, /Ark and deepseek list rates/);
  assert.match(p.policyNote, /2 \/ 0\.04 \/ 8/);
  assert.match(p.policyNote, /1 \/ 0\.02 \/ 4/);
  assert.match(p.policyNote, /No discount cutoff is shown/);
  assert.match(p.policyNote, /deepseek-v4\.1-flash-1017/);
  assert.match(p.schedule.sourceNote, /three listed routes/);
  assert.match(p.schedule.sourceNote, /agentuniverse currently 20% off list/);
  assert.match(p.schedule.sourceNote, /peak 1\.6\/0\.032\/6\.4/);
  assert.match(p.schedule.sourceNote, /off-peak 0\.8\/0\.016\/3\.2/);
  assert.equal(p.periods.peak.badge, '2× off-peak');
  assert.equal(p.periods.offPeak.badge, '1× off-peak');
  assert.match(p.periods.peak.detail, /agentuniverse 20% lower: CNY 1\.60 \/ 0\.032 \/ 6\.40/);
  assert.match(p.periods.offPeak.detail, /agentuniverse 20% lower: CNY 0\.80 \/ 0\.016 \/ 3\.20/);
  assert.equal(p.source, 'https://tokendance.space/models/deepseek-v4.1-flash-1214');
});


test('Every checked profile is at least as fresh as the current audit timestamp', () => {
  for (const profile of config.profiles) {
    if (profile.slug === 'bumo') {
      assert.equal(profile.verifiedAt, '2026-12-29T09:07:20Z', 'Bumo source was unavailable on 2026-12-30');
      continue;
    }
    assert.ok(profile.verifiedAt >= CURRENT_VERIFIED_AT, profile.slug);
  }
  const codex = config.profiles.find(p => p.slug === 'codex');
  assert.equal(codex.enabled, false);
  assert.match(config.profiles.find(p => p.slug === 'zai-glm53-flash').policyNote, /final night is unverified/);
  assert.match(config.profiles.find(p => p.slug === 'alibaba-model-studio').policyNote, /deepseek-v4.1-flash-1214/);
  assert.match(config.profiles.find(p => p.slug === 'alibaba-model-studio').policyNote, /deepseek-v4-pro-0813/);
  assert.match(config.profiles.find(p => p.slug === 'alibaba-model-studio').policyNote, /deepseek-v4-flash-0731/);
  assert.equal(sample('alibaba-model-studio', '2026-12-21T08:30:00+08:00').key, 'offPeak');
  assert.equal(sample('alibaba-model-studio', '2026-12-21T14:00:00+08:00').key, 'peak');
  assert.equal(sample('alibaba-model-studio', '2027-01-01T14:00:00+08:00').key, 'offPeak');
});

test('ToAPIs uses both published split UTC peak windows', () => {
  for (const [time, key] of [['00:59:59', 'offPeak'], ['01:00:00', 'peak'], ['04:00:00', 'offPeak'], ['06:00:00', 'peak'], ['10:00:00', 'offPeak']]) {
    assert.equal(sample('toapis', `2026-12-22T${time}Z`).key, key);
  }
});

test('Huawei Flash 1214 uses split weekday peaks with holidays off-peak and publishes international USD rates', () => {
  const p = config.profiles.find(p => p.slug === 'huawei-maas-1214');
  assert.equal(p.verifiedAt, CURRENT_VERIFIED_AT);
  assert.match(p.product, /mainland China & international/);
  assert.match(p.policyNote, /International USD per million: peak 0\.006 \/ 0\.30 \/ 1\.20; off-peak 0\.003 \/ 0\.15 \/ 0\.60/);
  assert.match(p.policyNote, /intl\/en-us\/price-maas\/price-maas-0002\.html/);
  for (const [instant, key] of [['2026-12-21T08:59:59+08:00', 'offPeak'], ['2026-12-21T09:00:00+08:00', 'peak'], ['2026-12-21T12:00:00+08:00', 'offPeak'], ['2026-12-21T14:00:00+08:00', 'peak'], ['2026-12-21T18:00:00+08:00', 'offPeak'], ['2026-12-19T14:00:00+08:00', 'offPeak'], ['2027-01-01T14:00:00+08:00', 'offPeak']]) {
    assert.equal(sample('huawei-maas-1214', instant).key, key);
  }
});

test('Huawei MaaS switches at 08:00 and 21:00 Beijing even on weekends', () => {
  for (const [time, key] of [['07:59:59', 'offPeak'], ['08:00:00', 'peak'], ['20:59:59', 'peak'], ['21:00:00', 'offPeak']]) {
    assert.equal(sample('huawei-maas', `2026-12-20T${time}+08:00`).key, key);
  }
});

test('QwenCloud Qwen keeps its daily UTC+8 night discount while DeepSeek moved to weekday Beijing off-peak', () => {
  for (const slug of ['qwencloud', 'qwencloud-deepseek']) {
    const p = config.profiles.find(p => p.slug === slug);
    assert.equal(p.provider, 'QwenCloud');
    assert.match(p.source, /^https:\/\/docs\.qwencloud\.com\//);
    assert.match(p.policyNote, /Singapore region with Global deployment/);
    assert.match(p.policyNote, /automated scripts and application backends are excluded/);
    assert.equal(p.periodOverrides, undefined);
    assert.equal(sample(slug, '2026-10-25T14:00:00Z').key, 'offPeak');
    assert.equal(sample(slug, '2026-11-01T14:00:00Z').key, 'offPeak');
  }
  const q = config.profiles.find(p => p.slug === 'qwencloud');
  assert.equal(q.schedule.timeZone, 'Asia/Singapore');
  assert.equal(sample('qwencloud', '2026-10-17T21:59:59+08:00').key, 'peak');
  assert.equal(sample('qwencloud', '2026-10-17T22:00:00+08:00').key, 'offPeak');
  assert.equal(sample('qwencloud', '2026-10-18T07:59:59+08:00').key, 'offPeak');
  assert.equal(sample('qwencloud', '2026-10-18T08:00:00+08:00').key, 'peak');
  assert.equal(sample('qwencloud', '2026-10-01T12:00:00+08:00').key, 'peak');
  assert.equal(q.periods.offPeak.badge, '0.4× credits');
  assert.match(q.policyNote, /Individual only/);
  assert.match(q.policyNote, /Team page does not publish this Qwen discount/);
  assert.match(q.policyNote, /No published effective date or end date/);
  assert.ok(context.renderedOutlook('qwencloud', '2026-10-15T13:00:00Z').periods.length >= 3);

  const ds = config.profiles.find(p => p.slug === 'qwencloud-deepseek');
  assert.equal(ds.schedule.timeZone, 'Asia/Shanghai');
  assert.equal(ds.schedule.publicHolidayTimeZone, 'Asia/Shanghai');
  assert.deepEqual(ds.schedule.peakDays, [1, 2, 3, 4, 5]);
  assert.deepEqual(ds.schedule.peakWindows, [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }]);
  assert.equal(ds.schedule.publicHolidayDates.includes('2027-01-01'), true);
  for (const [time, key] of [['08:59:59', 'offPeak'], ['09:00:00', 'peak'], ['11:59:59', 'peak'], ['12:00:00', 'offPeak'], ['13:59:59', 'offPeak'], ['14:00:00', 'peak'], ['17:59:59', 'peak'], ['18:00:00', 'offPeak']]) {
    assert.equal(sample('qwencloud-deepseek', `2026-12-21T${time}+08:00`).key, key, time);
  }
  // Weekends, designated make-up workdays and Chinese public holidays are all off-peak.
  assert.equal(sample('qwencloud-deepseek', '2026-12-19T10:00:00+08:00').key, 'offPeak');
  assert.equal(sample('qwencloud-deepseek', '2026-10-10T10:00:00+08:00').key, 'offPeak');
  assert.equal(sample('qwencloud-deepseek', '2026-10-01T10:00:00+08:00').key, 'offPeak');
  assert.equal(sample('qwencloud-deepseek', '2027-01-01T10:00:00+08:00').key, 'offPeak');
  assert.equal(sample('qwencloud-deepseek', '2027-01-04T10:00:00+08:00').key, 'peak');
  assert.equal(ds.periods.offPeak.badge, '0.5× credits');
  assert.match(ds.policyNote, /Individual and Team only/);
  assert.match(ds.policyNote, /undated deepseek-v4-pro ID is not listed/);
  assert.match(ds.policyNote, /deepseek-v4.1-flash-1214/);
  assert.match(ds.policyNote, /deepseek-v4-flash-0731/);
  assert.match(ds.policyNote, /weekends \(even designated workdays\)/);
  assert.match(ds.policyNote, /Chinese public holidays/);
  assert.match(ds.policyNote, /planned for Dec 18, 2026 at 00:00 UTC\+8/);
  assert.match(ds.policyNote, /exact rollout time possibly varying/);
  assert.match(ds.policyNote, /no published end date/);
  assert.ok(context.renderedOutlook('qwencloud-deepseek', '2026-12-21T08:30:00+08:00').periods.length >= 3);
});

test('QwenCloud pay-as-you-go API lists regional USD rates and the Dec 18 weekday schedule', () => {
  const p = config.profiles.find(p => p.slug === 'qwencloud-api');
  assert.ok(p);
  assert.equal(p.provider, 'QwenCloud');
  assert.equal(p.source, 'https://docs.qwencloud.com/models/deepseek-v4-1-flash');
  assert.equal(p.verifiedAt, CURRENT_VERIFIED_AT);
  assert.match(p.policyNote, /pay-as-you-go API, not Token Plan/);
  assert.match(p.policyNote, /0\.15\/0\.003\/0\.60 vs peak 0\.30\/0\.006\/1\.20/);
  assert.match(p.policyNote, /0\.141\/0\.003\/0\.565 vs peak 0\.283\/0\.006\/1\.131/);
  assert.match(p.policyNote, /Dec 18, 2026 at 00:00 UTC\+8/);
  assert.equal(sample('qwencloud-api', '2026-12-21T08:59:59+08:00').key, 'offPeak');
  assert.equal(sample('qwencloud-api', '2026-12-21T09:00:00+08:00').key, 'peak');
  assert.equal(sample('qwencloud-api', '2026-12-21T12:00:00+08:00').key, 'offPeak');
  assert.equal(sample('qwencloud-api', '2026-12-21T14:00:00+08:00').key, 'peak');
  assert.equal(sample('qwencloud-api', '2026-12-21T18:00:00+08:00').key, 'offPeak');
  assert.equal(sample('qwencloud-api', '2026-12-19T10:00:00+08:00').key, 'offPeak');
  assert.equal(sample('qwencloud-api', '2026-10-01T10:00:00+08:00').key, 'offPeak');
  assert.equal(sample('qwencloud-api', '2027-01-04T10:00:00+08:00').key, 'peak');
  assert.equal(p.periods.peak.badge, '≈2× off-peak');
  assert.equal(p.periods.offPeak.badge, '1× off-peak');
});

test('Swarms night clock qualifies post-completion billing and per-model fees across DST', () => {
  const profile = config.profiles.find(p => p.slug === 'swarms');
  assert.match(profile.policyNote, /after it finishes, not when you submit/);
  assert.match(profile.policyNote, /model's price plus a 15% service fee/);
  assert.match(profile.policyNote, /\$0\.01 per-agent fee is unchanged/);
  assert.match(profile.policyNote, /Swarm Completions only, not other endpoints/);
  assert.match(profile.policyNote, /usage\.billing_info/);
  for (const period of Object.values(profile.periods)) assert.match(period.status, /if billed now/);
  // Pacific daylight time: 20:00 = 03:00Z; standard resumes at 06:00 = 13:00Z.
  assert.equal(sample('swarms', '2026-10-13T02:59:59Z').key, 'peak');
  assert.equal(sample('swarms', '2026-10-13T03:00:00Z').key, 'offPeak');
  assert.equal(sample('swarms', '2026-10-13T12:59:59Z').key, 'offPeak');
  assert.equal(sample('swarms', '2026-10-13T13:00:00Z').key, 'peak');
  // Pacific standard time: both edges shift by an hour, weekends remain daily.
  assert.equal(sample('swarms', '2026-11-08T03:59:59Z').key, 'peak');
  assert.equal(sample('swarms', '2026-11-08T04:00:00Z').key, 'offPeak');
  assert.equal(sample('swarms', '2026-11-08T13:59:59Z').key, 'offPeak');
  assert.equal(sample('swarms', '2026-11-08T14:00:00Z').key, 'peak');
});

test('MiMo discloses legacy routing and conflicting switch times without inventing a rate change', () => {
  const profile = config.profiles.find(p => p.slug === 'mimo');
  assert.match(profile.policyNote, /retired on Oct 21, 2026 at 10:00 Beijing/);
  assert.match(profile.policyNote, /model IDs no longer work/);
  assert.match(profile.policyNote, /historical Oct 14 notice conflicted/);
  assert.doesNotMatch(profile.model, /ends Oct 21/);
  assert.equal(profile.schedule.overrides, undefined);
  for (const day of ['2026-10-10', '2026-10-14', '2026-10-21']) {
    assert.equal(sample('mimo', `${day}T03:00:00+08:00`).badge, '0.8× credits');
    assert.equal(sample('mimo', `${day}T12:00:00+08:00`).badge, '1× credits');
  }
});

test('GoldFlow dated Flash route follows its own settlement-time supplier clock', () => {
  const profile = config.profiles.find(p => p.slug === 'goldflow');
  assert.equal(profile.schedule.timeZone, 'Asia/Shanghai');
  assert.equal(profile.schedule.publicHolidayDates, undefined);
  assert.equal(profile.id, 'goldflow-deepseek-v4-1-flash-260910');
  assert.match(profile.policyNote, /settlement/);
  assert.match(profile.policyNote, /Absolute prices depend on your supplier group/);
  assert.match(profile.policyNote, /does not publish a public-holiday exemption/);
  assert.match(profile.source, /^https:\/\/goldflow\.cc\/pricing\//);
  for (const [time, key] of [['08:59:59','offPeak'], ['09:00:00','peak'], ['11:59:59','peak'], ['12:00:00','offPeak'], ['13:59:59','offPeak'], ['14:00:00','peak'], ['17:59:59','peak'], ['18:00:00','offPeak']]) {
    assert.equal(sample('goldflow', `2026-10-12T${time}+08:00`).key, key, time);
  }
  for (const date of ['2026-10-10','2026-10-11']) {
    assert.equal(sample('goldflow', `${date}T10:00:00+08:00`).badge, '1× off-peak');
  }
  assert.equal(sample('goldflow', '2026-10-01T10:00:00+08:00').key, 'peak');
  assert.equal(sample('deepseek', '2026-10-01T10:00:00+08:00').key, 'offPeak');
  const result = context.renderedOutlook('goldflow', '2026-10-12T08:30:00+08:00');
  assert.equal(result.periods[0].end.toISOString(), '2026-10-12T01:00:00.000Z');
  assert.match(result.html, /2× off-peak/);
  assert.match(result.html, /1× off-peak/);
});

test('Expired Baidu campaign headings describe current standard pricing', () => {
  for (const slug of ['baidu-qianfan-deepseek', 'baidu-qianfan-glm53']) {
    const profile = config.profiles.find(p => p.slug === slug);
    assert.equal(profile.product, 'Qianfan API');
    assert.equal(profile.temporary, false);
    assert.match(profile.source, /\/doc\/qianfan\//);
    assert.doesNotMatch([profile.title, profile.subtitle, profile.kicker].join(' '), /campaign|limited-time|40% off/i);
    assert.match(profile.schedule.sourceNote, /campaign ended Oct 7/);
    assert.doesNotMatch(sample(slug, '2026-10-08T07:01:18Z').key, /^campaign/);
  }
  assert.equal(sample('baidu-qianfan-deepseek', '2026-10-08T07:01:18Z').badge, '2× idle');
  assert.equal(sample('baidu-qianfan-glm53', '2026-10-08T07:01:18Z').badge, '1× base');
  assert.match(config.profiles.find(p => p.slug === 'zai-glm53-flash').policyNote, /campaign has ended/);
});

test('Baidu retains its stated cutoff and explicitly labels the unverified time zone', () => {
  for (const slug of ['baidu-qianfan-deepseek', 'baidu-qianfan-glm53']) {
    const profile = config.profiles.find(p => p.slug === slug);
    assert.equal(profile.verifiedAt, CURRENT_VERIFIED_AT);
    assert.match(profile.policyNote, /does not explicitly label a time zone/);
    assert.match(profile.schedule.sourceNote, /2026-10-07 23:59/);
    // Existing interpretation: the published 23:59 minute is inclusive, Beijing assumed.
    assert.match(sample(slug, '2026-10-07T15:59:59.999Z').key, /^campaign/);
    assert.doesNotMatch(sample(slug, '2026-10-07T16:00:00Z').key, /^campaign/);
    const outlook = context.renderedOutlook(slug, '2026-10-07T23:30:00+08:00');
    assert.equal(outlook.periods[0].end.toISOString(), '2026-10-07T16:00:00.000Z');
  }
});

test('Baidu Flash 1214 adds weekday peaks and drops the old Pro cached-input deadline wording', () => {
  const profile = config.profiles.find(p => p.slug === 'baidu-qianfan-1214');
  assert.equal(profile.id, 'baidu-qianfan-deepseek-v4-1-flash-1214');
  assert.equal(profile.verifiedAt, CURRENT_VERIFIED_AT);
  assert.match(profile.policyNote, /DeepSeek-V4\.1-Flash-1214/);
  assert.match(profile.policyNote, /peak 2 \/ 0\.04 \/ 8; idle 1 \/ 0\.02 \/ 4/);
  assert.match(profile.policyNote, /Chinese public holidays/);
  assert.match(profile.policyNote, /adjusted weekend workdays/);
  assert.match(profile.policyNote, /assumes Beijing time/);
  for (const [time, key] of [['08:59:59', 'offPeak'], ['09:00:00', 'peak'], ['11:59:59', 'peak'], ['12:00:00', 'offPeak'], ['13:59:59', 'offPeak'], ['14:00:00', 'peak'], ['17:59:59', 'peak'], ['18:00:00', 'offPeak']]) {
    assert.equal(sample(profile.slug, `2026-12-21T${time}+08:00`).key, key, time);
  }
  assert.equal(sample(profile.slug, '2026-12-19T10:00:00+08:00').key, 'offPeak');
  assert.equal(sample(profile.slug, '2026-10-01T10:00:00+08:00').key, 'offPeak');
  assert.equal(sample(profile.slug, '2027-01-01T10:00:00+08:00').key, 'offPeak');
  // 工作日 is not defined to include official weekend make-up workdays; this profile does not add them.
  assert.equal(sample(profile.slug, '2026-10-10T10:00:00+08:00').key, 'offPeak');
  assert.equal(sample(profile.slug, '2027-01-04T10:00:00+08:00').key, 'peak');
  const old = config.profiles.find(p => p.slug === 'baidu-qianfan-deepseek');
  assert.doesNotMatch(old.policyNote, /Sep 9–Oct 30 Pro 0813 cached-input price window/);
  assert.equal(old.verifiedAt, CURRENT_VERIFIED_AT);
  assert.equal(old.schedule.overrides.length, 2);
  assert.equal(sample(old.slug, '2026-10-31T10:00:00+08:00').badge, '2× idle');
  assert.doesNotMatch(config.profiles.find(p => p.slug === 'baidu-qianfan-glm53').policyNote, /Oct 30/);
});

test('Z.ai date-only cutoff retains the documented final-night uncertainty', () => {
  assert.equal(sample('zai', '2026-10-07T23:59:59.999+08:00').key, 'promotion');
  assert.equal(sample('zai', '2026-10-08T00:00:00+08:00').key, 'offPeak');
  // Regression for the existing window-start-date interpretation, not provider confirmation.
  assert.equal(sample('zai-glm53-flash', '2026-10-08T08:59:59.999+08:00').key, 'campaign');
  assert.equal(sample('zai-glm53-flash', '2026-10-08T09:00:00+08:00').key, 'offPeak');
  assert.equal(sample('zai-glm53-flash', '2026-10-08T14:00:00+08:00').key, 'peak');
  assert.equal(sample('zai-glm53-flash', '2026-10-08T23:00:00+08:00').key, 'offPeak');
  assert.match(config.profiles.find(p => p.slug === 'zai-glm53-flash').policyNote, /final night is unverified/);
});

test('Qoder Plus night promotion stops at the published October 22 cutoff', () => {
  for (const slug of ['qoder-qwen37-plus', 'qoder-qwen37-plus-service-account']) {
    assert.equal(sample(slug, '2026-10-22T03:00:00+08:00').badge, '0.04× credits');
    for (const instant of ['2026-10-22T22:00:00+08:00', '2026-10-23T03:00:00+08:00', '2026-11-10T23:00:00+08:00']) {
      assert.equal(sample(slug, instant).badge, '0.1× credits');
    }
    const p = config.profiles.find(p => p.slug === slug);
    assert.equal(p.periods.offPeak.badge, '0.1× credits', 'Persistent off-peak legend cannot advertise an expired discount');
    assert.equal(p.schedule.sourceWindows, 'All day');
    const result = context.renderedOutlook(slug, '2026-11-10T03:00:00+08:00');
    assert.equal(result.periods.length, 1);
    assert.doesNotMatch(result.html, /Discounted 0\.04/);
  }
});

test('Qoder Flash free offer ends exactly at midnight November 7 and uses separate night windows', () => {
  assert.equal(sample('qoder-qwen38-flash', '2026-11-06T23:59:59.999+08:00').badge, 'Free');
  assert.equal(sample('qoder-qwen38-flash', '2026-11-07T00:00:00+08:00').badge, '0.04× credits');
  for (const date of ['2026-11-07', '2026-11-08', '2026-11-10']) {
    for (const [time, ordinary, service] of [
      ['00:59:59', '0.04× credits', '0.1× credits'], ['01:00:00', '0.04× credits', '0.04× credits'],
      ['06:59:59', '0.04× credits', '0.04× credits'], ['07:00:00', '0.04× credits', '0.1× credits'],
      ['08:00:00', '0.1× credits', '0.1× credits'], ['21:59:59', '0.1× credits', '0.1× credits'],
      ['22:00:00', '0.04× credits', '0.1× credits']
    ]) {
      assert.equal(sample('qoder-qwen38-flash', date + 'T' + time + '+08:00').badge, ordinary);
      assert.equal(sample('qoder-qwen38-flash-service-account', date + 'T' + time + '+08:00').badge, service);
    }
  }
  const result = context.renderedOutlook('qoder-qwen38-flash', '2026-11-10T00:00:00+08:00');
  assert.doesNotMatch(result.html, /Free promotion/);
  assert.match(config.profiles.find(p => p.slug === 'qoder-qwen38-flash').policyNote, /paying users, including Teams and Enterprise/);
});

test('Qoder Service Accounts now share the daily 22:00–08:00 Beijing window', () => {
  for (const [slug, day, night] of [['max', '0.5× credits', '0.2× credits'], ['flash', '0.1× credits', '0.04× credits']]) {
    for (const [time, expected] of [['07:59:59', night], ['08:00:00', day], ['21:59:59', day], ['22:00:00', night]]) {
      assert.equal(sample(`qoder-qwen38-${slug}-service-account`, `2026-11-21T${time}+08:00`).badge, expected);
    }
  }
});

test('B.AI Qwen Flash switches from 30% to 80% at October 22 17:00 Beijing, then to 70% at its December 31 switch instant', () => {
  assert.equal(sample('bai-qwen38-flash', '2026-10-22T16:59:59.999+08:00').badge, '0.3× base');
  assert.equal(sample('bai-qwen38-flash', '2026-10-22T17:00:00+08:00').badge, '0.8× base');
  assert.equal(sample('bai-qwen38-flash', '2026-10-22T11:00:00+02:00').badge, '0.8× base');
  assert.equal(sample('bai-qwen38-flash', '2026-11-10T00:00:00+01:00').badge, '0.8× base');
  const p = config.profiles.find(p => p.slug === 'bai-qwen38-flash');
  const switchMs = Date.parse(p.schedule.overrides.find(o => o.period === 'campaign70').startAt);
  assert.equal(sample(p.slug, new Date(switchMs - 1000).toISOString()).badge, '0.8× base');
  assert.equal(sample(p.slug, new Date(switchMs).toISOString()).badge, '0.7× base');
  const switchAt = new Date(switchMs + 8 * 3600000).toISOString().replace(/\.\d{3}Z$/, '+08:00');
  assert.equal(p.schedule.overrides.find(o => o.period === 'campaign80').endAt, switchAt);
  assert.equal(p.schedule.overrides.find(o => o.period === 'campaign70').startAt, switchAt);
  assert.equal(p.kicker, 'Qwen3.8-Flash · 30% promotional discount');
  assert.match(p.schedule.sourceNote, /70% of standard reference thereafter/);
});

test('Alibaba confidential Flash tariff is route-specific and honors Beijing off-peak exceptions', () => {
  const p = config.profiles.find(p => p.slug === 'alibaba-confidential');
  assert.ok(p.policyNote.includes('Only cmaas-deepseek-v4-flash-0731'));
  for (const [instant, key] of [['2026-12-21T09:00:00+08:00', 'peak'], ['2026-12-21T12:00:00+08:00', 'offPeak'], ['2026-12-19T14:00:00+08:00', 'offPeak'], ['2027-01-01T14:00:00+08:00', 'offPeak']]) {
    assert.equal(sample(p.slug, instant).key, key);
  }
});

test('Alibaba PAI Token Service uses daily Beijing 08:00–22:00 peak pricing', () => {
  const p = config.profiles.find(p => p.slug === 'alibaba-pai-token');
  assert.ok(p);
  assert.equal(p.id, 'alibaba-pai-token-deepseek');
  assert.equal(p.verifiedAt, CURRENT_VERIFIED_AT);
  assert.equal(p.source, 'https://www.alibabacloud.com/help/en/pai/product-overview/billing-of-pai-token-service');
  assert.equal(p.schedule.timeZone, 'Asia/Shanghai');
  assert.deepEqual(p.schedule.peakDays, [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(p.schedule.peakWindows, [{ start: '08:00', end: '22:00' }]);
  assert.equal(p.schedule.publicHolidayDates, undefined);
  for (const [time, key] of [['07:59:59', 'offPeak'], ['08:00:00', 'peak'], ['21:59:59', 'peak'], ['22:00:00', 'offPeak']]) {
    assert.equal(sample(p.slug, '2026-12-21T' + time + '+08:00').key, key, time);
  }
  assert.equal(sample(p.slug, '2026-12-19T10:00:00+08:00').key, 'peak');
  assert.equal(sample(p.slug, '2027-01-01T10:00:00+08:00').key, 'peak');
  assert.equal(p.periods.peak.badge, '2× off-peak');
  assert.equal(p.periods.offPeak.badge, '1× off-peak');
  assert.match(p.policyNote, /DeepSeek-V4\.1-Flash-1017/);
  assert.match(p.policyNote, /DeepSeek-V4-Pro-0813/);
  assert.match(p.policyNote, /0\.3396 \/ 1\.3572 vs 0\.1692 \/ 0\.678/);
  assert.match(p.policyNote, /0\.36 \/ 1\.44 vs 0\.18 \/ 0\.72/);
  assert.match(p.policyNote, /plain DeepSeek-V4-Pro is flat-priced/);
  assert.match(p.policyNote, /Cache-hit prices are not listed/);
  assert.match(p.policyNote, /08:00–22:00 Beijing daily/);
});

test('Current model scope distinguishes retired non-vendor Tencent from vendor and Token Plan IDs', () => {
  assert.equal(sample('alibaba-deepseek', '2026-12-18T09:00:00+08:00').key, 'peak');
  assert.equal(sample('alibaba-deepseek', '2026-12-18T12:00:00+08:00').key, 'offPeak');
  assert.equal(sample('alibaba-deepseek', '2027-01-01T14:00:00+08:00').key, 'offPeak');
  assert.equal(sample('alibaba-deepseek', '2026-12-19T14:00:00+08:00').key, 'offPeak');
  const ga = config.profiles.find(p => p.slug === 'tencent-v4-ga');
  assert.match(ga.model, /Flash 1214/);
  assert.match(ga.model, /Flash 1017/);
  assert.doesNotMatch(ga.model, /Flash 0731/);
  assert.match(ga.policyNote, /0\.30\/0\.006\/1\.2/);
  const vendor = config.profiles.find(p => p.slug === 'tencent');
  assert.match(vendor.model, /Flash 1214/);
  assert.doesNotMatch(vendor.model, /Flash 0731/);
  assert.match(vendor.policyNote, /0\.30\/0\.006\/1\.2/);
  assert.match(vendor.policyNote, /0\.15\/0\.003\/0\.6/);
  assert.match(vendor.policyNote, /deepseek-v4-pro-202606/);
  assert.match(ga.policyNote, /deepseek-v4-pro-0813/);
  for (const slug of ['alibaba-deepseek', 'qwencloud-deepseek']) {
    const p = config.profiles.find(p => p.slug === slug);
    assert.match(p.model, /Flash 1017/);
    assert.match(p.schedule.sourceNote + p.policyNote, /deepseek-v4.1-flash-1017|four listed/);
    assert.equal(sample(slug, '2026-11-10T22:00:00+08:00').badge, '0.5× credits');
  }
});

test('Swarms makes paid membership and free-model fee exceptions explicit', () => {
  const p = config.profiles.find(p => p.slug === 'swarms');
  assert.match(p.product, /paid members/);
  assert.match(p.policyNote, /Free accounts pay full rate at all hours/);
  assert.match(p.policyNote, /OpenRouter free models have zero token and agent fees/);
});

test('Expired Qoder Max discounts do not survive their exact end instant', () => {
  assert.equal(sample('qoder-qwen37-max', '2026-09-30T21:59:59+08:00').badge, '0.5× credits');
  for (const instant of ['2026-09-30T22:00:00+08:00', '2026-10-06T23:00:00+08:00', '2026-10-07T04:00:00+08:00']) {
    assert.equal(sample('qoder-qwen37-max', instant).badge, '0.5× credits');
  }
  const result = context.renderedOutlook('qoder-qwen37-max', '2026-10-06T12:00:00+08:00');
  assert.equal(result.periods.length, 1);
  assert.equal(result.periods[0].hasKnownEnd, false);
});


test('GoldFlow Flash 1214 adds a supplier-group-dependent weekday settlement clock', () => {
  const p = config.profiles.find(p => p.slug === 'goldflow-1214');
  assert.equal(p.id, 'goldflow-deepseek-v4-1-flash-261214');
  assert.equal(p.model, 'DeepSeek V4.1 Flash 261214');
  assert.equal(p.verifiedAt, CURRENT_VERIFIED_AT);
  assert.equal(p.source, 'https://goldflow.cc/pricing/deepseek-v4-1-flash-261214');
  assert.equal(p.schedule.timeZone, 'Asia/Shanghai');
  assert.equal(p.schedule.publicHolidayDates, undefined);
  assert.match(p.policyNote, /Official group/);
  assert.match(p.policyNote, /Volcengine group/);
  assert.match(p.policyNote, /0\.18 \/ 0\.0036 \/ 0\.72/);
  assert.match(p.policyNote, /0\.09 \/ 0\.0018 \/ 0\.36/);
  assert.match(p.policyNote, /0\.135 \/ 0\.0027 \/ 0\.54/);
  assert.match(p.policyNote, /0\.0675 \/ 0\.00135 \/ 0\.27/);
  assert.match(p.policyNote, /settlement/);
  assert.match(p.policyNote, /Tool fees are charged separately/);
  for (const [time, key] of [['08:59:59', 'offPeak'], ['09:00:00', 'peak'], ['11:59:59', 'peak'], ['12:00:00', 'offPeak'], ['13:59:59', 'offPeak'], ['14:00:00', 'peak'], ['17:59:59', 'peak'], ['18:00:00', 'offPeak']]) {
    assert.equal(sample(p.slug, '2026-12-21T' + time + '+08:00').key, key, time);
  }
  assert.equal(sample(p.slug, '2026-12-19T10:00:00+08:00').key, 'offPeak');
  assert.equal(sample(p.slug, '2026-10-01T10:00:00+08:00').key, 'peak');
  assert.equal(config.profiles.find(q => q.slug === 'goldflow').verifiedAt, CURRENT_VERIFIED_AT);
});

test('AIHubMix Flash 1214 Alibaba Cloud route applies UTC windows on the cn_workday calendar', () => {
  const p = config.profiles.find(p => p.slug === 'aihubmix-1214-alicloud');
  assert.equal(p.schedule.timeZone, 'UTC');
  assert.equal(p.schedule.dayTimeZone, 'Asia/Shanghai');
  assert.equal(p.schedule.publicWorkdayDates.length, 10);
  assert.equal(p.schedule.publicHolidayDates.includes('2027-01-01'), true);
  assert.match(p.policyNote, /alicloud-deepseek-v4\.1-flash-1214/);
  assert.match(p.policyNote, /cn_workday/);
  assert.match(p.policyNote, /0\.1408/);
  assert.match(p.policyNote, /0\.2816/);
  assert.match(p.policyNote, /70% off/);
  for (const [instant, key] of [
    ['2026-12-21T00:59:59Z', 'offPeak'], ['2026-12-21T01:00:00Z', 'peak'],
    ['2026-12-21T03:59:59Z', 'peak'], ['2026-12-21T04:00:00Z', 'offPeak'],
    ['2026-12-21T05:59:59Z', 'offPeak'], ['2026-12-21T06:00:00Z', 'peak'],
    ['2026-12-21T09:59:59Z', 'peak'], ['2026-12-21T10:00:00Z', 'offPeak'],
    ['2026-12-19T01:00:00Z', 'offPeak']
  ]) {
    assert.equal(sample(p.slug, instant).key, key, instant);
  }
  // Oct 10, 2026 is an official make-up workday; Oct 1 is a public holiday; Oct 11 is a Sunday.
  assert.equal(sample(p.slug, '2026-10-10T01:00:00Z').key, 'peak');
  assert.equal(sample(p.slug, '2026-10-11T01:00:00Z').key, 'offPeak');
  assert.equal(sample(p.slug, '2026-10-01T01:00:00Z').key, 'offPeak');
  assert.equal(sample(p.slug, '2027-01-01T01:00:00Z').key, 'offPeak');
  assert.equal(sample(p.slug, '2027-01-04T01:00:00Z').key, 'peak');
});

test('Openference discounts Flash 1214 Uncensored on-demand rates 25% daily from 14:00 to 24:00 UTC', () => {
  const p = config.profiles.find(p => p.slug === 'openference-uncensored-1214');
  assert.ok(p);
  assert.equal(p.provider, 'Openference');
  assert.equal(p.model, 'DeepSeek V4.1 Flash 1214 Uncensored');
  assert.equal(p.product, 'On-demand API credits');
  assert.equal(p.source, 'https://openference.com/models/DeepSeek-V4.1-Flash-1214-Uncensored');
  assert.ok(p.verifiedAt >= CURRENT_VERIFIED_AT);
  assert.equal(p.schedule.timeZone, 'UTC');
  assert.deepEqual(p.schedule.peakDays, [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(p.schedule.peakWindows, [{ start: '00:00', end: '14:00' }]);
  assert.equal(p.schedule.publicHolidayDates, undefined);
  assert.match(p.policyNote, /DeepSeek-V4\.1-Flash-1214-Uncensored/);
  assert.match(p.policyNote, /25% off daily UTC 14:00–24:00/);
  assert.match(p.policyNote, /standard 0\.30\/1\.20\/0\.10/);
  assert.match(p.policyNote, /off-peak 0\.225\/0\.90\/0\.075/);
  assert.match(p.policyNote, /on-demand credit usage/);
  assert.match(p.policyNote, /plan allowances meter this model at standard rates/);
  assert.match(p.policyNote, /No published end date/);
  for (const [instant, key] of [
    ['2026-12-30T13:59:59Z', 'peak'], ['2026-12-30T14:00:00Z', 'offPeak'],
    ['2026-12-30T23:59:59Z', 'offPeak'], ['2026-12-31T00:00:00Z', 'peak'],
    ['2026-12-31T13:59:59Z', 'peak'], ['2026-12-31T14:00:00Z', 'offPeak'],
    ['2027-01-03T15:00:00Z', 'offPeak'], ['2027-01-04T01:00:00Z', 'peak']
  ]) {
    assert.equal(sample(p.slug, instant).key, key, instant);
  }
  assert.equal(sample(p.slug, '2026-12-31T13:00:00Z').badge, '1× standard');
  assert.equal(sample(p.slug, '2026-12-31T14:00:00Z').badge, '25% off');
});

test('Footer and profile notes show local date and time for data updates and both profile timestamps', () => {
  assert.match(config.updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  const updated = context.formatDataUpdated(config.updatedAt, new Date('2026-12-25T13:00:00Z'));
  assert.match(updated, /^Pricing data last updated: /);
  assert.notEqual(updated, 'Pricing data last updated: --');
  assert.match(updated, new RegExp(config.updatedAt.slice(0, 4)));
  assert.match(updated, /\d{1,2}:\d{2}/);
  assert.doesNotMatch(updated, /date only/);
  const verified = context.formatVerifiedAt(CURRENT_VERIFIED_AT);
  assert.match(verified, /^Last verified: /);
  assert.match(verified, new RegExp(CURRENT_VERIFIED_AT.slice(0, 4)));
  assert.match(verified, /\d{1,2}:\d{2}/);
  const profileUpdated = context.formatProfileUpdatedAt(CURRENT_VERIFIED_AT);
  assert.match(profileUpdated, /^Last updated: /);
  assert.match(profileUpdated, new RegExp(CURRENT_VERIFIED_AT.slice(0, 4)));
  assert.match(profileUpdated, /\d{1,2}:\d{2}/);
  assert.equal(context.formatVerifiedAt(''), '');
  assert.equal(context.formatVerifiedAt('bad'), '');
  assert.equal(context.formatProfileUpdatedAt(''), '');
  assert.equal(context.formatProfileUpdatedAt('bad'), '');
  assert.equal(context.formatDataUpdated('bad'), 'Pricing data last updated: --');
  assert.match(html, /id="verifiedNote"/);
  assert.match(html, /id="updatedNote"/);
  assert.match(html, /formatVerifiedAt\(activeProfile\.verifiedAt\)/);
  assert.match(html, /formatProfileUpdatedAt\(activeProfile\.updatedAt\)/);
});

test('Profiles keep separate full Last verified and Last updated timestamps', () => {
  for (const profile of config.profiles) {
    assert.match(profile.verifiedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, profile.slug);
    assert.match(profile.updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, profile.slug);
  }
  assert.equal(config.profiles.find(p => p.slug === 'zai-glm53-flash').updatedAt, '2026-12-27T23:50:45Z');
  assert.equal(config.profiles.find(p => p.slug === 'openrouter-deepseek-alibaba').updatedAt, '2026-12-27T23:29:40Z');
  assert.equal(config.profiles.find(p => p.slug === 'tokendance-v41-flash-1214').updatedAt, '2026-12-28T09:11:07Z');
  assert.ok(config.profiles.some(p => p.updatedAt !== p.verifiedAt));
  assert.equal(config.profiles.find(p => p.slug === 'deepseek').updatedAt, '2026-12-15T09:03:39Z');
  const invalidUpdated = JSON.parse(JSON.stringify(config));
  invalidUpdated.profiles.find(p => p.kind !== 'reset').updatedAt = '2026-12-27';
  assert.throws(() => context.validatePricingConfig(invalidUpdated), /Invalid updatedAt timestamp/);
  const invalidVerified = JSON.parse(JSON.stringify(config));
  invalidVerified.profiles.find(p => p.kind !== 'reset').verifiedAt = '2026-12-27';
  assert.throws(() => context.validatePricingConfig(invalidVerified), /Invalid verifiedAt timestamp/);
});


test('Audit refreshes every reachable profile and leaves Bumo verifiedAt unchanged', () => {
  const bumo = config.profiles.find(p => p.slug === 'bumo');
  assert.equal(bumo.verifiedAt, '2026-12-29T09:07:20Z');
  for (const profile of config.profiles) {
    if (profile.slug === 'bumo') continue;
    assert.equal(profile.verifiedAt, CURRENT_VERIFIED_AT, profile.slug);
  }
  assert.equal(config.updatedAt, CURRENT_VERIFIED_AT);
});

test('MiniMax Code off-peak doubles subscription Token allowance daily 23:00–09:00 Beijing', () => {
  const p = config.profiles.find(p => p.slug === 'minimax-code-offpeak');
  assert.ok(p);
  assert.equal(p.id, 'minimax-code-offpeak');
  assert.equal(p.provider, 'MiniMax');
  assert.equal(p.temporary, true);
  assert.equal(p.source, 'https://platform.minimaxi.com/docs/m-plan/off-peak-offer');
  assert.equal(p.verifiedAt, CURRENT_VERIFIED_AT);
  assert.equal(p.updatedAt, CURRENT_VERIFIED_AT);
  assert.equal(p.schedule.timeZone, 'Asia/Shanghai');
  assert.deepEqual(p.schedule.peakDays, [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(p.schedule.peakWindows, [{ start: '09:00', end: '23:00' }]);
  assert.equal(p.schedule.publicHolidayDates, undefined);
  assert.match(p.policyNote, /M Plan and Token Plan/);
  assert.match(p.policyNote, /subscription allowance/);
  assert.match(p.policyNote, /paid credit packs/);
  assert.match(p.policyNote, /M4, M3\.1 Flash, M3/);
  assert.match(p.policyNote, /no start date/i);
  assert.match(p.policyNote, /end will be announced separately/);
  for (const [instant, key] of [
    ['2027-01-01T08:59:59+08:00', 'offPeak'],
    ['2027-01-01T09:00:00+08:00', 'peak'],
    ['2027-01-01T22:59:59+08:00', 'peak'],
    ['2027-01-01T23:00:00+08:00', 'offPeak'],
    ['2027-01-02T08:59:59+08:00', 'offPeak'],
    ['2027-01-02T09:00:00+08:00', 'peak']
  ]) {
    assert.equal(sample(p.slug, instant).key, key, instant);
  }
  assert.equal(sample(p.slug, '2027-01-01T09:00:00+08:00').badge, '1× allowance');
  assert.equal(sample(p.slug, '2027-01-01T23:00:00+08:00').badge, '2× allowance');
});

test('MiniMax DeepSeek Flash uses weekday Beijing peaks and Chinese public holidays off-peak', () => {
  const p = config.profiles.find(p => p.slug === 'minimax-deepseek');
  assert.ok(p);
  assert.equal(p.id, 'minimax-deepseek-v4-1-flash');
  assert.equal(p.provider, 'MiniMax');
  assert.equal(p.model, 'DeepSeek V4.1 Flash 1214');
  assert.equal(p.temporary, false);
  assert.equal(p.source, 'https://platform.minimaxi.com/docs/pricing/overview');
  assert.equal(p.verifiedAt, CURRENT_VERIFIED_AT);
  assert.equal(p.updatedAt, CURRENT_VERIFIED_AT);
  assert.equal(p.schedule.timeZone, 'Asia/Shanghai');
  assert.deepEqual(p.schedule.peakDays, [1, 2, 3, 4, 5]);
  assert.deepEqual(p.schedule.peakWindows, [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }]);
  assert.equal(p.schedule.publicHolidayDates.includes('2026-10-01'), true);
  assert.equal(p.schedule.publicHolidayDates.includes('2027-01-01'), true);
  assert.match(p.policyNote, /DeepSeek-V4\.1-Flash-1214/);
  assert.match(p.policyNote, /2\.00 \/ 0\.04 \/ 8\.00/);
  assert.match(p.policyNote, /1\.00 \/ 0\.02 \/ 4\.00/);
  assert.match(p.policyNote, /M Plan and Token Plan/);
  assert.match(p.policyNote, /paid credit packs/);
  assert.match(p.policyNote, /subscription API Key/);
  for (const [instant, key] of [
    ['2026-12-21T08:59:59+08:00', 'offPeak'],
    ['2026-12-21T09:00:00+08:00', 'peak'],
    ['2026-12-21T11:59:59+08:00', 'peak'],
    ['2026-12-21T12:00:00+08:00', 'offPeak'],
    ['2026-12-21T13:59:59+08:00', 'offPeak'],
    ['2026-12-21T14:00:00+08:00', 'peak'],
    ['2026-12-21T17:59:59+08:00', 'peak'],
    ['2026-12-21T18:00:00+08:00', 'offPeak'],
    ['2026-12-19T10:00:00+08:00', 'offPeak'],
    ['2026-10-01T10:00:00+08:00', 'offPeak'],
    ['2027-01-01T10:00:00+08:00', 'offPeak'],
    ['2027-01-04T10:00:00+08:00', 'peak']
  ]) {
    assert.equal(sample(p.slug, instant).key, key, instant);
  }
});

test('StepFun deepseek-v4.1-flash uses weekday Beijing peaks and Chinese public holidays off-peak', () => {
  const p = config.profiles.find(p => p.slug === 'stepfun-deepseek');
  assert.ok(p);
  assert.equal(p.id, 'stepfun-deepseek-v4-1-flash');
  assert.equal(p.provider, 'StepFun');
  assert.equal(p.model, 'DeepSeek V4.1 Flash');
  assert.equal(p.temporary, false);
  assert.equal(p.source, 'https://platform.stepfun.com/docs/zh/guides/pricing/details');
  assert.equal(p.verifiedAt, CURRENT_VERIFIED_AT);
  assert.equal(p.updatedAt, CURRENT_VERIFIED_AT);
  assert.equal(p.schedule.timeZone, 'Asia/Shanghai');
  assert.deepEqual(p.schedule.peakDays, [1, 2, 3, 4, 5]);
  assert.deepEqual(p.schedule.peakWindows, [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }]);
  assert.equal(p.schedule.publicHolidayDates.includes('2026-10-01'), true);
  assert.equal(p.schedule.publicHolidayDates.includes('2027-01-01'), true);
  assert.match(p.policyNote, /deepseek-v4\.1-flash/);
  assert.match(p.policyNote, /2\.00 \/ 0\.04 \/ 8\.00/);
  assert.match(p.policyNote, /1\.00 \/ 0\.02 \/ 4\.00/);
  assert.match(p.policyNote, /Other StepFun models are flat-priced/);
  for (const [instant, key] of [
    ['2026-12-21T08:59:59+08:00', 'offPeak'],
    ['2026-12-21T09:00:00+08:00', 'peak'],
    ['2026-12-21T11:59:59+08:00', 'peak'],
    ['2026-12-21T12:00:00+08:00', 'offPeak'],
    ['2026-12-21T13:59:59+08:00', 'offPeak'],
    ['2026-12-21T14:00:00+08:00', 'peak'],
    ['2026-12-21T17:59:59+08:00', 'peak'],
    ['2026-12-21T18:00:00+08:00', 'offPeak'],
    ['2026-12-19T10:00:00+08:00', 'offPeak'],
    ['2026-10-01T10:00:00+08:00', 'offPeak'],
    ['2027-01-01T10:00:00+08:00', 'offPeak'],
    ['2027-01-04T10:00:00+08:00', 'peak']
  ]) {
    assert.equal(sample(p.slug, instant).key, key, instant);
  }
});

test('Baidu Qianfan ERNIE-5.5-Flash uses daily 08:00–22:00 Beijing peak and deep-thinking activity prices', () => {
  const p = config.profiles.find(p => p.slug === 'baidu-qianfan-ernie55-flash');
  assert.ok(p);
  assert.equal(p.id, 'baidu-qianfan-ernie-5-5-flash');
  assert.equal(p.provider, 'Baidu Qianfan');
  assert.equal(p.model, 'ERNIE-5.5-Flash / ERNIE-5.5-Flash-Preview');
  assert.equal(p.temporary, false);
  assert.equal(p.source, 'https://cloud.baidu.com/doc/qianfan/s/wmh4sv6ya');
  assert.equal(p.verifiedAt, CURRENT_VERIFIED_AT);
  assert.equal(p.updatedAt, CURRENT_VERIFIED_AT);
  assert.equal(p.schedule.timeZone, 'Asia/Shanghai');
  assert.deepEqual(p.schedule.peakDays, [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(p.schedule.peakWindows, [{ start: '08:00', end: '22:00' }]);
  assert.equal(p.schedule.publicHolidayDates, undefined);
  assert.match(p.policyNote, /ERNIE-5\.5-Flash-Preview/);
  assert.match(p.policyNote, /2 \/ 0\.2 \/ 8/);
  assert.match(p.policyNote, /1 \/ 0\.1 \/ 4/);
  assert.match(p.policyNote, /peak 1 \/ 0\.1 \/ 4/);
  assert.match(p.policyNote, /off-peak 0\.5 \/ 0\.05 \/ 2/);
  assert.match(p.policyNote, /No activity period/);
  assert.match(p.policyNote, /assumes Beijing time/);
  for (const [instant, key] of [
    ['2026-12-21T07:59:59+08:00', 'offPeak'],
    ['2026-12-21T08:00:00+08:00', 'peak'],
    ['2026-12-21T21:59:59+08:00', 'peak'],
    ['2026-12-21T22:00:00+08:00', 'offPeak'],
    ['2026-12-19T10:00:00+08:00', 'peak'],
    ['2027-01-01T10:00:00+08:00', 'peak']
  ]) {
    assert.equal(sample(p.slug, instant).key, key, instant);
  }
  assert.equal(sample(p.slug, '2026-12-21T10:00:00+08:00').badge, '2× off-peak');
  assert.equal(sample(p.slug, '2026-12-21T23:00:00+08:00').badge, '0.5× peak');
});
