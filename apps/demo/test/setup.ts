import { cleanup } from "@testing-library/react"
import { afterEach } from "vitest"
import { registerLocales } from "../src/i18n"
import en from "../src/i18n/en.json"
import sv from "../src/i18n/sv.json"

registerLocales({ sv, en })

afterEach(() => {
  if (typeof document !== "undefined") cleanup()
})
