import { mediaCore } from "../../src/main/media/core.ts";

// Exact-input reuse still exercises the bundled binaries and real publication paths.
await import("../create-fixtures.ts");
await import("./architecture.ts");
await import("./cut-accuracy.ts");
await import("./joins.ts");
mediaCore.stop();
