// Compatibility barrel combining client-runtime metadata (routeMeta.ts) and
// build-time HTML/JSON-LD builders (routeHtml.ts). Client runtime modules must
// import ./routeMeta directly so benchmark JSON and JSON-LD never enter main.js.

export * from "./routeHtml"
export * from "./routeMeta"
