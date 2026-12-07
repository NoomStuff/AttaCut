import { mkdtemp, writeFile, stat, link, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { protectDiagnosticDestination } from "./diagnostics";
import type { ProbedSource } from "./media/probe";

it("protects source paths and surviving hard links while allowing diagnostics for a missing source", async () => {
   const directory = await mkdtemp(join(tmpdir(), "attacut-diagnostics-"));
   try {
      const path = join(directory, "source.mp4");
      const alias = join(directory, "alias.json");
      await writeFile(path, "original");
      await link(path, alias);
      const info = await stat(path);
      const source = { path, fileIdentity: { device: info.dev, inode: info.ino } } as ProbedSource;
      await expect(protectDiagnosticDestination(path, [source])).rejects.toThrow("cannot replace");
      await expect(protectDiagnosticDestination(alias, [source])).rejects.toThrow("linked");
      await rm(path);
      await expect(protectDiagnosticDestination(alias, [source])).rejects.toThrow("linked");
      await expect(protectDiagnosticDestination(join(directory, "report.json"), [source])).resolves.toBeUndefined();
      const folder = join(directory, "folder.json");
      await mkdir(folder);
      await expect(protectDiagnosticDestination(folder, [source])).rejects.toThrow("Choose a file");
   } finally {
      await rm(directory, { recursive: true, force: true });
   }
});
