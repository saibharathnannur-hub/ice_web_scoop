// Run the site against captured feeds (no internet needed):  node test/serve-offline.mjs
import "./mockFetch.mjs";
await import("../src/server.js");
