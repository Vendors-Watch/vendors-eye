/**
 * Quoted excerpts from Google's first-party archived AUP versions.
 * These are evidence fixtures, not generated customer change records.
 */
export const googleCloudAupEvidence = {
  label: "First-party archived policy excerpt pair",
  sourceUrl: "https://cloud.google.com/terms/aup?hl=en",
  beforeVersionUrl: "https://cloud.google.com/archive/terms/aup-20250701?hl=en",
  beforeVersion: "Google Cloud AUP, last modified July 1, 2025",
  beforeText: [
    "Customer agrees not to, and not to allow third parties to use the Services:",
    "to disable, interfere with or circumvent any aspect of the Services, Software, or the equipment used to provide the Services;",
    "to generate, distribute, publish or facilitate unsolicited mass email, promotions, advertisements, or other solicitations (\"spam\");",
  ].join("\n"),
  afterVersionUrl: "https://cloud.google.com/archive/terms/aup-20251013?hl=en",
  afterVersion: "Google Cloud AUP, last modified October 13, 2025",
  afterText: [
    "You agree not, and not to allow third parties or Your End Users, to use the Services:",
    "to alter, disable, interfere with or circumvent any aspect of the Services, Software, or the equipment used to provide the Services;",
    "to test or reverse-engineer the Services in order to find limitations or vulnerabilities, or to evade filtering capabilities, except as expressly permitted in the Agreement;",
    "to generate, distribute, publish or facilitate unsolicited mass email, promotions, advertisements, or other solicitations (\"spam\");",
  ].join("\n"),
} as const;
