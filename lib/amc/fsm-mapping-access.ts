/*
  AMC -> FSM mapping is a setup screen for whoever maintains the Zoho FSM
  link, not for the business (3 Dec 2026, the user): only these accounts see
  it -- the menu entry, the page, its API routes and the "Mapping" link on a
  contract -- whatever their role grants. The AMC FSM mapping permission no
  longer opens it.
*/
export const FSM_MAPPING_EMAILS: readonly string[] = ["balochdanish2020@gmail.com"];

export function canSeeFsmMapping(email: string | null | undefined): boolean {
  const normalised = email?.trim().toLowerCase();
  return Boolean(normalised && FSM_MAPPING_EMAILS.includes(normalised));
}
