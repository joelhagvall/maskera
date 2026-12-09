/** The "Egen text" tab: the visitor's own text or file. */
export const OWN_TEXT_ID = "fritext"

export interface Scenario {
  id: string
  name: string
  tagline: string
  text: string
}

export function getScenarios(): Scenario[] {
  return copy.scenarios
}

import copy from "./i18n"
