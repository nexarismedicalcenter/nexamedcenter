"use strict";

const DAY_MS = 24 * 60 * 60 * 1_000;
const TIME_ZONE = "America/Port-au-Prince";
const DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function parseDay(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  if (year < 1900 || year > 2100) return null;
  const nominalMs = Date.UTC(year, month - 1, day);
  if (new Date(nominalMs).toISOString().slice(0, 10) !== value) return null;
  return nominalMs;
}

function localDayStartMs(nominalMs) {
  let candidateMs = nominalMs;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const parts = Object.fromEntries(DATE_FORMATTER.formatToParts(new Date(candidateMs)).map((part) => [part.type, part.value]));
    const representedAsUtc = Date.UTC(
      Number(parts.year), Number(parts.month) - 1, Number(parts.day),
      Number(parts.hour), Number(parts.minute), Number(parts.second),
    );
    const difference = nominalMs - representedAsUtc;
    if (difference === 0) return candidateMs;
    candidateMs += difference;
  }
  throw new Error("Could not resolve a local NEXA calendar day.");
}

function parseNexaLocalDateRange(fromValue, toValue, maxDays = 31) {
  const fromNominal = parseDay(fromValue);
  const toNominal = parseDay(toValue);
  if (fromNominal === null || toNominal === null || toNominal < fromNominal) return null;
  const days = (toNominal - fromNominal) / DAY_MS + 1;
  if (!Number.isSafeInteger(days) || days < 1 || days > maxDays) return null;
  return {
    from: fromValue,
    to: toValue,
    fromDate: new Date(localDayStartMs(fromNominal)),
    toDate: new Date(localDayStartMs(toNominal)),
    toExclusiveDate: new Date(localDayStartMs(toNominal + DAY_MS)),
    timeZone: TIME_ZONE,
  };
}

module.exports = { parseNexaLocalDateRange };
