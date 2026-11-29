import { StrictMode } from "react"
import { createRoot, hydrateRoot } from "react-dom/client"
import { App } from "./App"
import { DeferredAnalytics } from "./components/DeferredAnalytics"
import { loadLocale, localeFromPath } from "./i18n"
import { viewFromPath } from "./routing"
import { loadView } from "./views"
import "./styles.css"

// Load only the active locale and page chunk before hydrating the prerendered
// markup so hydration matches synchronously without downloading other routes or
// the other language's copy.
const pathname = window.location.pathname
void Promise.all([loadLocale(localeFromPath(pathname)), loadView(viewFromPath(pathname))]).then(
  () => {
    const container = document.getElementById("root") as HTMLElement
    const tree = (
      <StrictMode>
        <App />
        <DeferredAnalytics />
      </StrictMode>
    )

    if (container.hasChildNodes()) {
      hydrateRoot(container, tree)
    } else {
      createRoot(container).render(tree)
    }
  },
)
