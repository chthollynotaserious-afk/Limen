export const HOME_PUBLIC_AREA_LABEL = 'Synthetic London Fixture';

const UK_FULL_POSTCODE_RE = /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i;
const FLAT_UNIT_RE = /\b(?:flat|apt|apartment|unit|room)\s*\d+[a-z]?\b/i;
const STREET_NUMBER_RE = /\b\d{1,4}[a-z]?\s+(?:[a-z][a-z.'’-]*\s+){1,5}(?:road|rd|street|st|avenue|ave|lane|ln|drive|dr|close|way|crescent|grove|terrace|place|square)\b/i;

export function redactStreetNumbers(text) {
  return text.replace(new RegExp(STREET_NUMBER_RE.source, 'gi'), '[某处]');
}

export function detectResidentialLeak(text) {
  const value = String(text ?? '');
  if (!value) return null;
  if (UK_FULL_POSTCODE_RE.test(value)) return 'UK_POSTCODE';
  if (FLAT_UNIT_RE.test(value)) return 'FLAT_OR_UNIT_NUMBER';
  if (STREET_NUMBER_RE.test(value)) return 'STREET_DOOR_NUMBER';
  return null;
}

export function assertNoResidentialLeak(text, context = 'location') {
  const leakType = detectResidentialLeak(text);
  if (leakType) {
    throw new Error(`PRIVACY_REDLINE_VIOLATION(${context}): detected ${leakType}`);
  }
  return String(text ?? '');
}

export function sanitizeLocationLabel(label, { isPrivateHome = false } = {}) {
  if (isPrivateHome) {
    return HOME_PUBLIC_AREA_LABEL;
  }
  const value = String(label ?? '').trim();
  if (!value) return HOME_PUBLIC_AREA_LABEL;
  if (detectResidentialLeak(value)) {
    return HOME_PUBLIC_AREA_LABEL;
  }
  return value;
}
