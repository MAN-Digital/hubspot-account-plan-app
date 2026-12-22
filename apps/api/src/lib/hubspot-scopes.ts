/**
 * What the app asks HubSpot for. `app-hsmeta.json` must list the same scopes;
 * the scaffold test compares the two.
 */
export const HUBSPOT_REQUIRED_SCOPES = [
  "oauth",
  "crm.objects.companies.read",
  "crm.objects.contacts.read",
] as const;

/**
 * Only needed to send outreach. Optional because accounts without Sales or
 * Service Hub Professional have no sequences and must still be able to install.
 */
export const HUBSPOT_OPTIONAL_SCOPES = [
  "automation.sequences.read",
  "automation.sequences.enrollments.write",
  "crm.objects.contacts.write",
] as const;
