export const OWNERSHIP_TYPES = Object.freeze(['Tool', 'Process', 'Application', 'Service', 'Other']);

export function ownershipUrl(value) {
  if (!value) return '';
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
  } catch { return ''; }
}
