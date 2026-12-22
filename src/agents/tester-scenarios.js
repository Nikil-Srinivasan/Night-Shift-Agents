// The Tester's Day.js smoke scenarios. Each is data, `{ name, code }`, where `code` is a fixed expression
// over `dayjs` whose value is compared between the base commit and the fix. Nothing here comes from a
// model or from an issue's text. Every date is fixed and the checks run with TZ=UTC, so the same code
// gives the same value on every run, and only a change in the library can change it.

/**
 * Groups of scenarios. `plugins` are the Day.js plugins a group needs; `smoke` runs for every fix, and
 * `more` only when the fix changes that plugin or the core.
 */
export const GROUPS = {
  core: {
    plugins: [],
    smoke: [
      { name: "parse an ISO string", code: "dayjs('2020-03-15T10:20:30.123Z').toISOString()" },
      { name: "parse a date only", code: "dayjs('2020-03-15').format('YYYY-MM-DD HH:mm:ss')" },
      { name: "parse something that is no date", code: "dayjs('not a date').isValid()" },
      {
        name: "format every token",
        code: "dayjs('2020-03-05T04:07:09.008Z').format('YYYY YY M MM MMM MMMM D DD d dd ddd dddd H HH h hh m mm s ss SSS A a Z ZZ')",
      },
      { name: "format by default", code: "dayjs('2020-03-05T04:07:09Z').format()" },
      { name: "add a month at the end of January", code: "dayjs('2020-01-31').add(1, 'month').format('YYYY-MM-DD')" },
      { name: "add hours across a day", code: "dayjs('2020-01-01T00:00:00Z').add(25, 'hour').toISOString()" },
      { name: "subtract a day across a month", code: "dayjs('2020-03-01').subtract(1, 'day').format('YYYY-MM-DD')" },
      { name: "subtract a year from 29 February", code: "dayjs('2020-02-29').subtract(1, 'year').format('YYYY-MM-DD')" },
      { name: "diff in days", code: "dayjs('2020-03-01').diff(dayjs('2020-01-01'), 'day')" },
      { name: "diff in months, not rounded", code: "dayjs('2020-03-15').diff(dayjs('2020-01-01'), 'month', true)" },
      { name: "diff in milliseconds", code: "dayjs('2020-01-02').diff('2020-01-01')" },
      { name: "start of the month", code: "dayjs('2020-03-15T10:20:30Z').startOf('month').toISOString()" },
      { name: "start of the week", code: "dayjs('2020-03-15T10:20:30Z').startOf('week').toISOString()" },
      { name: "end of the year", code: "dayjs('2020-03-15T10:20:30Z').endOf('year').toISOString()" },
      { name: "end of the day", code: "dayjs('2020-03-15T10:20:30Z').endOf('day').toISOString()" },
      {
        name: "isBefore",
        code: "[dayjs('2020-01-01').isBefore('2020-01-02'), dayjs('2020-01-02').isBefore('2020-01-01'), dayjs('2020-01-01').isBefore('2020-12-31', 'year')]",
      },
      {
        name: "isAfter",
        code: "[dayjs('2020-01-02').isAfter('2020-01-01'), dayjs('2020-01-01').isAfter('2020-01-02'), dayjs('2021-01-01').isAfter('2020-12-31', 'year')]",
      },
    ],
    more: [
      { name: "get and set", code: "[dayjs('2020-03-15').month(), dayjs('2020-03-15').date(31).format('YYYY-MM-DD'), dayjs('2020-03-15').day()]" },
      { name: "unix time", code: "[dayjs.unix(1584267630).toISOString(), dayjs('2020-03-15T10:20:30Z').unix(), dayjs('2020-03-15T10:20:30Z').valueOf()]" },
      { name: "isSame", code: "[dayjs('2020-03-15').isSame('2020-03-31', 'month'), dayjs('2020-03-15').isSame('2020-04-01', 'month')]" },
      { name: "days in month", code: "[dayjs('2020-02-10').daysInMonth(), dayjs('2021-02-10').daysInMonth()]" },
      { name: "clone is a copy", code: "(() => { const a = dayjs('2020-03-15'); const b = a.clone().add(1, 'day'); return [a.format('D'), b.format('D')]; })()" },
    ],
  },
  duration: {
    plugins: ["duration", "relativeTime"],
    smoke: [
      { name: "duration as an ISO string", code: "dayjs.duration(90061001).toISOString()" },
      { name: "duration in minutes", code: "dayjs.duration({ hours: 1, minutes: 30 }).asMinutes()" },
      { name: "duration in words", code: "dayjs.duration(1, 'day').add(2, 'hour').humanize()" },
    ],
    more: [
      { name: "duration from an ISO string, formatted", code: "dayjs.duration('P1Y2M3DT4H5M6S').format('YYYY-MM-DD HH:mm:ss')" },
      { name: "negative and small durations", code: "[dayjs.duration(-1500).seconds(), dayjs.duration(1500).milliseconds(), dayjs.duration(-1500).toISOString()]" },
      { name: "duration parts", code: "(() => { const d = dayjs.duration(100000000); return [d.days(), d.hours(), d.minutes(), d.seconds(), d.asHours()]; })()" },
      { name: "duration added to a date", code: "dayjs('2020-01-01').add(dayjs.duration({ months: 1, days: 2 })).format('YYYY-MM-DD')" },
      { name: "duration subtracted", code: "dayjs.duration(2, 'hours').subtract(30, 'minutes').asMinutes()" },
    ],
  },
  relativeTime: {
    plugins: ["relativeTime"],
    smoke: [
      { name: "relative time in the past", code: "dayjs('2020-01-01').from(dayjs('2020-03-01'))" },
      { name: "relative time to a moment soon", code: "dayjs('2020-01-01T00:00:00Z').to(dayjs('2020-01-01T00:00:44Z'))" },
    ],
    more: [
      { name: "relative time without a suffix", code: "dayjs('2019-01-01').from('2020-06-01', true)" },
      { name: "relative time in years", code: "dayjs('2010-01-01').to('2020-06-01')" },
    ],
  },
  utc: {
    plugins: ["utc"],
    smoke: [
      { name: "parse in UTC", code: "dayjs.utc('2020-03-15T10:20:30').format()" },
      { name: "UTC offset", code: "dayjs('2020-03-15T10:20:30Z').utcOffset(120).format()" },
    ],
    more: [
      { name: "UTC to local and back", code: "[dayjs.utc('2020-03-15').local().isUTC(), dayjs('2020-03-15').utc().isUTC()]" },
      { name: "UTC start of day", code: "dayjs.utc('2020-03-15T10:20:30Z').startOf('day').toISOString()" },
    ],
  },
  customParseFormat: {
    plugins: ["customParseFormat"],
    smoke: [
      { name: "parse by a format", code: "dayjs('05/02/69 1:02:03 PM -05:00', 'MM/DD/YY H:mm:ss A Z').toISOString()" },
      { name: "strict parse of a bad date", code: "dayjs('2020-13-01', 'YYYY-MM-DD', true).isValid()" },
    ],
    more: [
      { name: "parse month first", code: "dayjs('12-25-1995', 'MM-DD-YYYY').format('YYYY-MM-DD')" },
      { name: "parse with several formats", code: "dayjs('25.12.1995', ['YYYY-MM-DD', 'DD.MM.YYYY']).format('YYYY-MM-DD')" },
    ],
  },
  advancedFormat: {
    plugins: ["advancedFormat"],
    smoke: [],
    more: [{ name: "advanced format tokens", code: "dayjs('2020-03-15T10:20:30Z').format('Q Do k kk X x')" }],
  },
  isBetween: {
    plugins: ["isBetween"],
    smoke: [],
    more: [{ name: "isBetween", code: "[dayjs('2020-03-15').isBetween('2020-03-01', '2020-03-31'), dayjs('2020-03-01').isBetween('2020-03-01', '2020-03-31', 'day', '[)')]" }],
  },
  weekOfYear: {
    plugins: ["weekOfYear"],
    smoke: [],
    more: [{ name: "week of the year", code: "[dayjs('2020-01-01').week(), dayjs('2020-12-31').week()]" }],
  },
  quarterOfYear: {
    plugins: ["quarterOfYear"],
    smoke: [],
    more: [{ name: "quarter of the year", code: "[dayjs('2020-05-15').quarter(), dayjs('2020-05-15').startOf('quarter').format('YYYY-MM-DD')]" }],
  },
  dayOfYear: {
    plugins: ["dayOfYear"],
    smoke: [],
    more: [{ name: "day of the year", code: "[dayjs('2020-12-31').dayOfYear(), dayjs('2020-03-01').dayOfYear(1).format('YYYY-MM-DD')]" }],
  },
};

/** The groups whose `smoke` scenarios run for every fix. */
export const SMOKE_GROUPS = ["core", "duration", "relativeTime", "utc", "customParseFormat"];

const CORE_FILE = /^(src\/(index|utils|constant)\.js|test\/(parse|display|manipulate|query|utils|constructor|get-set|comparison)\.test\.js)$/;

/** The group a changed file belongs to: a plugin by its folder or test file, or the core. Null for any other file. */
export function groupOf(file) {
  if (CORE_FILE.test(file)) return "core";
  const plugin = /^(?:src\/plugin\/(\w+)\/|test\/plugin\/(\w+)\.test\.js$)/.exec(file);
  const name = plugin?.[1] ?? plugin?.[2];
  return name && Object.hasOwn(GROUPS, name) ? name : null;
}

/** The scenarios for a fix that changed `files`, each named by its group, and the plugins they need. */
export function scenariosFor(files) {
  const matched = [...new Set(files.map(groupOf).filter(Boolean))];
  const scenarios = [];
  const used = [...new Set([...SMOKE_GROUPS, ...matched])];
  for (const group of used) {
    const { smoke, more } = GROUPS[group];
    const chosen = [...(SMOKE_GROUPS.includes(group) ? smoke : []), ...(matched.includes(group) ? more : [])];
    scenarios.push(...chosen.map(({ name, code }) => ({ name: `${group}: ${name}`, code })));
  }
  const plugins = [...new Set(used.flatMap((group) => GROUPS[group].plugins))];
  return { scenarios, plugins, matched };
}
