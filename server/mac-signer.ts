/** The `codesign -R` requirement for a Developer ID Application certificate that Apple issued to `team`. */
export const macSignerRequirement = (team: string): string => [
  "=anchor apple generic",
  "certificate 1[field.1.2.840.113635.100.6.2.6] exists",
  "certificate leaf[field.1.2.840.113635.100.6.1.13] exists",
  `certificate leaf[subject.OU] = "${team}"`,
].join(" and ");
